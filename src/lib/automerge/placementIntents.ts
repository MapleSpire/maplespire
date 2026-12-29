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

import type { Connection, Diagram, Group, LowerConnectionRouting, Position, Size } from '../../types'
import type { KvStore } from '../modelQuery/kvStore'
import { isDerivedKey } from './routeFields'
import { heldRoute, putRoute } from './routeWrites'
import { cleanLowerRouting, lowerRoutingFields, withLowerRoutingForSpace, withOtherSpaceRouting } from '../diagrams/lowerRouting'
import {
  cloneSentMark,
  deepEqualPlain,
  entityIntentTabId,
  isSentMark,
  type SentCarrier,
  type SentMark,
} from './entityIntents'
import { adoptSingleKeyLegacyJournal, adoptTabJournalNamespace } from './tabJournalAdoption'
import { PINNED_WORKSPACE_FIELD, isStaleDurabilityStore, rekeyJournalEntries } from './durabilityNamespace'
import type { DiagramDoc } from './types'

export type PlacementLayoutSpace = '2d' | '3d'

export interface PendingObjectPlacement {
  id: string
  position: Position
  size: Size
}

export interface PendingGroupPlacement {
  id: string
  position?: Position
  size?: Size
  autoSize?: boolean
}

export interface PendingConnectionPlacement {
  id: string
  data: Partial<Connection>
}

/**
 * The routing of one connection ON THIS DIAGRAM. Unlike a connection record —
 * which targets the model documents — this is diagram-scoped, like an object
 * placement: it is written into the DiagramDoc (`routeFields.ts` says where),
 * and only the DiagramDoc carries it.
 */
export interface PendingLowerRoutePlacement {
  /** The key of `Diagram.lowerRouting` (`connectionRouteKey`): the pair
   * `${fromId}→${toId}` of a derived connection, the id of a direct one. */
  pair: string
  /** ABSOLUTE for the record's space: a field of that space absent here is
   * cleared when the record is applied, so a replay is idempotent. */
  routing: LowerConnectionRouting
  /**
   * The routing the OTHER space was drawn with when this edit gave the diagram
   * its first route for the connection (or froze its 3D board). An entry is
   * absolute for both spaces, so writing one half alone would clear what the
   * other was drawn with. Written only where the entry holds no field of that
   * space: it is a copy, never an edit, and must not cover a colleague's.
   */
  other?: LowerConnectionRouting
}

export interface PlacementIntentBatch {
  objects?: PendingObjectPlacement[]
  groups?: PendingGroupPlacement[]
  connections?: PendingConnectionPlacement[]
  lowerRoutes?: PendingLowerRoutePlacement[]
}

interface PendingRecordBase {
  workspaceKey: string
  diagramId: string
  space: PlacementLayoutSpace
  revision: number
  /** Wall clock at record time: revisions are
   * per-tab counters and incomparable across tabs, so adoption needs a
   * recency tiebreak or the last-adopted tab's geometry wins arbitrarily.
   * Absent on legacy v1 records (treated as oldest). */
  recordedAt?: number
  id: string
  /** put back by a repoint (`requeueSent`), or recorded over one that was. */
  carried?: true
  /** the shape's place on the screen before the gesture, or before the
   * first of those not written yet. Still the document's: nobody moved it since,
   * whatever the clocks say. */
  seen?: { position: Position; size: Size }
  /** where the gestures before this one, that no server has confirmed,
   * found the shape and left it. The document of a new version may have any of
   * them, and none is someone else's. In the version they were sent to they
   * say nothing: its document has a history. */
  own?: Array<{ position: Position; size: Size }>
  /** The workspace the last of them was sent to. */
  ownIn?: string
  /** there were more of them than `own` keeps. */
  ownMore?: true
  /** someone gave the shape a place since. Nothing writes this one: it is
   * kept until the review that offers it is on this browser's disk. */
  passed?: true
  /** Present only on a SENT record — the entity journal's stage, for the same
   * reason (`SentMark` in entityIntents.ts): the carrier was flushed locally,
   * no server has confirmed it, and a repoint must be able to put it back. */
  sent?: SentMark
}

interface PendingObjectRecord extends PendingRecordBase, PendingObjectPlacement {
  kind: 'object'
}

interface PendingGroupRecord extends PendingRecordBase, PendingGroupPlacement {
  kind: 'group'
}

interface PendingConnectionRecord extends PendingRecordBase, PendingConnectionPlacement {
  kind: 'connection'
}

/** `id` is the pair (the record key needs one); `routing` as in the batch. */
interface PendingLowerRouteRecord extends PendingRecordBase {
  kind: 'lowerRoute'
  routing: LowerConnectionRouting
  other?: LowerConnectionRouting
}

export type SerializedPlacementIntent =
  | PendingObjectRecord
  | PendingGroupRecord
  | PendingConnectionRecord
  | PendingLowerRouteRecord

export interface PlacementIntentSnapshot {
  throughRevision: number
  objects: Array<PendingObjectPlacement & { space: PlacementLayoutSpace }>
  groups: Array<PendingGroupPlacement & { space: PlacementLayoutSpace }>
  connections: Array<PendingConnectionPlacement & { space: PlacementLayoutSpace }>
  lowerRoutes: Array<PendingLowerRoutePlacement & { space: PlacementLayoutSpace }>
}

export interface PlacedShape {
  kind: 'object' | 'group'
  id: string
  space: PlacementLayoutSpace
  position: Position
  size: Size
  /** When, in ms; 0 when nothing says. */
  at: number
  revision: number
  /** The places the user started from; empty when nothing says. */
  knew: Array<{ position: Position; size: Size }>
  /** There were others, not kept: one that is not in `knew` says nothing. */
  more?: true
}

type Place = { position: Position; size: Size }
/** where the user last saw the shapes of a diagram whose document is not
 * here: on the screen when they left it, in a render of the server drawn since
 * (it may be an older one), or where this tab put them while it was closed. Not
 * read in the store: a closed diagram has no places there, or those of its
 * first opening, and an object edited on another diagram has that one's place.
 * The last diagrams only, and of one document: a diagram deleted, then created
 * again elsewhere, keeps its id and has another. */
const seenPlaces = new Map<string, Record<PlacementLayoutSpace, Map<string, Place>> & { document?: string }>()
const SEEN_DIAGRAMS = 50
export function noteSeenPlaces(
  diagramId: string, space: PlacementLayoutSpace, places: Iterable<readonly [string, Partial<Place> | undefined]>, document?: string,
): void {
  if (document) keepSeenPlacesOf(diagramId, document)
  const seen: NonNullable<ReturnType<typeof seenPlaces.get>> = seenPlaces.get(diagramId) ?? { '2d': new Map<string, Place>(), '3d': new Map<string, Place>() }
  for (const [id, place] of places) if (place?.position && place.size) seen[space].set(id, { position: place.position, size: place.size })
  if (document) seen.document = document
  seenPlaces.delete(diagramId)
  seenPlaces.set(diagramId, seen)
  for (const oldest of seenPlaces.keys()) {
    if (seenPlaces.size <= SEEN_DIAGRAMS) break
    seenPlaces.delete(oldest)
  }
}
export function seenPlace(diagramId: string, space: PlacementLayoutSpace, id: string): Place | undefined {
  return seenPlaces.get(diagramId)?.[space].get(id)
}
/** The diagram's document is this one, or not known: what was seen in another is no version of it. */
export function keepSeenPlacesOf(diagramId: string, document: string | undefined): void {
  const of = seenPlaces.get(diagramId)?.document
  if (of !== undefined && of !== document) seenPlaces.delete(diagramId)
}
/** Its document is here and says it; or, of all, the workspace is left: another
 * version has the same ids. */
export function forgetSeenPlaces(diagramId?: string): void {
  if (diagramId === undefined) seenPlaces.clear()
  else seenPlaces.delete(diagramId)
}

/** The place the store shows for a shape, before the gesture changes it. */
export type SeenPlace = (id: string) => { position: Position; size: Size } | undefined

function seenOf(place: { position: Position; size: Size } | undefined): { seen?: { position: Position; size: Size } } {
  return place ? { seen: { position: { ...place.position }, size: { ...place.size } } } : {}
}

/** Enough for the moves of one shape between two answers of a server; an older
 * one is offered for review rather than taken for mine. */
const OWN_PLACES = 20

/** `booted`: the workspace whose documents are asked; null when it is not known,
 * and then it may be another one than they were sent to. */
function knownTo({ seen, own, ownIn, ownMore, carried }: PendingRecordBase, booted: string | null): Pick<PlacedShape, 'knew' | 'more'> {
  const elsewhere = carried || (ownIn !== undefined && ownIn !== booted)
  return { knew: [...(seen ? [seen] : []), ...(elsewhere ? own ?? [] : [])], ...(elsewhere && ownMore ? { more: true } : {}) }
}

/** Each place once, where it came last: a move starts where the one before ended. */
function keptOwn(places: NonNullable<PendingRecordBase['own']>, ownMore: true | undefined): Pick<PendingRecordBase, 'own' | 'ownMore'> {
  const once = new Map<string, { position: Position; size: Size }>()
  for (const place of places) {
    const { position, size } = place
    const key = [position.x, position.y, size.width, size.height].join(' ')
    once.delete(key)
    once.set(key, place)
  }
  const own = [...once.values()]
  return own.length === 0 ? {} : { own: own.slice(-OWN_PLACES), ...(ownMore || own.length > OWN_PLACES ? { ownMore: true } : {}) }
}

/** A group's record, for its automatic size alone. */
function withoutPlace(record: PendingGroupRecord): PendingGroupRecord {
  const { seen: _seen, own: _own, ownIn: _ownIn, ownMore: _ownMore, ...rest } = record
  return { ...rest, position: undefined, size: undefined }
}

function ownOf(before: SerializedPlacementIntent | undefined): Pick<PendingRecordBase, 'own' | 'ownIn' | 'ownMore'> {
  if (before?.kind !== 'object' && before?.kind !== 'group') return {}
  const left = before.position && before.size ? [{ position: { ...before.position }, size: { ...before.size } }] : []
  const kept = keptOwn([...(before.own ?? []), ...(before.seen ? [before.seen] : []), ...left], before.ownMore)
  const ownIn = before.sent?.workspace ?? before.ownIn
  return kept.own ? { ...kept, ...(ownIn ? { ownIn } : {}) } : {}
}

/** Records whose only carrier is the DiagramDoc (no model document involved):
 * shape placements, pure-geometry group placements and lower routes. */
export function isDiagramDocPlacementRecord(record: SerializedPlacementIntent): boolean {
  return record.kind === 'object'
    || record.kind === 'lowerRoute'
    || (record.kind === 'group' && record.autoSize === undefined)
}

function otherOf(other: LowerConnectionRouting | undefined): { other?: LowerConnectionRouting } {
  return other ? { other: cleanLowerRouting(other) } : {}
}

/** A copy of a record, sharing no structure with it. */
function cloneRecord(record: SerializedPlacementIntent): SerializedPlacementIntent {
  const sent = record.sent ? { sent: cloneSentMark(record.sent) } : {}
  if (record.kind === 'object') {
    return { ...record, position: { ...record.position }, size: { ...record.size }, ...sent }
  }
  if (record.kind === 'group') {
    return { ...record, position: clonePosition(record.position), size: cloneSize(record.size), ...sent }
  }
  if (record.kind === 'lowerRoute') {
    return { ...record, routing: cleanLowerRouting(record.routing), ...otherOf(record.other), ...sent }
  }
  return { ...record, data: { ...record.data }, ...sent }
}

export interface PlacementProjection {
  diagrams: Diagram[]
  groups: Group[]
  connections: Connection[]
}

/**
 * Apply a captured placement batch directly to the active DiagramDoc.
 *
 * Keeping this operation narrow is what prevents a drag from reconciling the
 * 30k-entry registry/model. It also deliberately writes absolute values, so a
 * replay after an interrupted save is idempotent.
 */
export function applyPlacementSnapshotToDiagramDoc(
  doc: DiagramDoc,
  snapshot: PlacementIntentSnapshot,
): void {
  for (const object of snapshot.objects) {
    if (object.space === '3d' && !doc.layouts3d) doc.layouts3d = {}
    if (object.space === '2d' && !doc.layouts) doc.layouts = {}
    // Re-read after initialization: Automerge wraps the inserted map in its
    // change proxy; mutating the raw `{}` returned by `??=` is not recorded.
    const layouts = object.space === '3d' ? doc.layouts3d! : doc.layouts!
    layouts[object.id] = {
      position: { ...object.position },
      size: { ...object.size },
    }
  }
  for (const group of snapshot.groups) {
    if (!group.position || !group.size) continue
    if (group.space === '3d' && !doc.layouts3d) doc.layouts3d = {}
    if (group.space === '2d' && !doc.layouts) doc.layouts = {}
    const layouts = group.space === '3d' ? doc.layouts3d! : doc.layouts!
    layouts[group.id] = {
      position: { ...group.position },
      size: { ...group.size },
    }
  }
  for (const route of snapshot.lowerRoutes) {
    if (!isDerivedKey(route.pair)) {
      const draft = doc as unknown as Record<string, unknown>
      const base = withOtherSpaceRouting(heldRoute(draft, route.pair), route.other, route.space)
      putRoute(draft, route.pair, withLowerRoutingForSpace(base, route.routing, route.space), route.space)
      continue
    }
    if (!doc.lowerRouting) doc.lowerRouting = {}
    // Re-read after each initialization, for the same proxy reason as above.
    const routes = doc.lowerRouting!
    if (!routes[route.pair]) routes[route.pair] = {}
    const entry = routes[route.pair] as Record<string, unknown>
    const other = cleanLowerRouting(route.other) as Record<string, unknown>
    const otherFields = lowerRoutingFields(route.space === '3d' ? '2d' : '3d')
    if (route.other && otherFields.every((field) => entry[field] === undefined)) {
      for (const field of otherFields) if (other[field] !== undefined) entry[field] = other[field]
    }
    const routing = cleanLowerRouting(route.routing) as Record<string, unknown>
    for (const field of lowerRoutingFields(route.space)) {
      if (routing[field] === undefined) {
        if (field in entry) delete entry[field]
      } else {
        entry[field] = routing[field]
      }
    }
  }
}

/** v2 since phase B: per-TAB keys + a registry, adopted at hydration — the
 * v1 single shared key let a clean sibling tab overwrite (or, at zero
 * pending, DELETE) the journal of the tab that still needed it, and the
 * entity journal's own docs named this file as the standing example of the
 * defect. The v1 key is adopted read-once at hydration like a crashed
 * sibling's. */
const STORAGE_PREFIX = 'pending-placement-intents:v2'
const REGISTRY_KEY = `${STORAGE_PREFIX}:tabs`
const tabStorageKey = (tabId: string) => `${STORAGE_PREFIX}:tab:${tabId}`
const LEGACY_V1_KEY = 'pending-placement-intents:v1'

/** What a namespace move (`durabilityJournalMove.ts`) must carry. */
export const PLACEMENT_INTENT_JOURNAL_LAYOUT = { registryKey: REGISTRY_KEY, keyOfTab: tabStorageKey } as const
export const PLACEMENT_INTENT_LEGACY_KEY = LEGACY_V1_KEY
const PERSIST_MAX_WAIT_MS = 500
const persistTimers = new Map<string, {
  store: KvStore
  timer: ReturnType<typeof setTimeout>
  pendingSince: number
}>()

function recordKey(record: Pick<PendingRecordBase, 'diagramId' | 'space' | 'id'> & { kind: string }): string {
  return `${record.diagramId}:${record.space}:${record.kind}:${record.id}`
}

function clonePosition(position: Position | undefined): Position | undefined {
  return position ? { ...position } : undefined
}

function cloneSize(size: Size | undefined): Size | undefined {
  return size ? { ...size } : undefined
}

/** Latest-wins local intent journal. Absolute placements make replay idempotent. */
export class PendingPlacementIntents {
  private revision = 0
  private readonly byWorkspace = new Map<string, Map<string, SerializedPlacementIntent>>()
  /** SENT records (see `PendingRecordBase.sent`): not replayed, not counted,
   * not projected — kept only so that a repoint can put them back. */
  private readonly sentByWorkspace = new Map<string, Map<string, SerializedPlacementIntent>>()
  /** see `PendingRecordBase.passed`. Not replayed, not projected, but
   * counted: until its review is recorded, leaving would lose it. */
  private readonly passedByWorkspace = new Map<string, Map<string, SerializedPlacementIntent>>()
  /** Mark order on a per-page counter; hydrated SENT records read 0. Same
   * release-round rule as the entity journal's `sentAt`. */
  private sentSequence = 0
  private readonly sentAt = new Map<string, number>()

  /** Ack ceiling for retirements planned NOW: an unconditional
   * MAX_SAFE_INTEGER acknowledgement would also swallow records recorded
   * AFTER the retirement was planned (a same-id recreation being dragged
   * while the witness flush is in flight). */
  get revisionNow(): number {
    return this.revision
  }

  record(
    workspaceKey: string,
    diagramId: string,
    space: PlacementLayoutSpace,
    batch: PlacementIntentBatch,
    seen?: SeenPlace,
  ): { revision: number; newKeys: boolean } {
    const revision = ++this.revision
    const now = Date.now()
    /** Not written yet, the earlier gesture's: the document has nothing since. */
    const seenBefore = (key: string, id: string) => {
      const held = records!.get(key)
      // A group may be there for its automatic size alone: it has no place yet.
      const placed = held?.kind !== 'group' || held.position !== undefined || held.size !== undefined
      if (held && placed && !held.carried) return { ...seenOf(held.seen), ...(held.own ? { own: held.own, ownIn: held.ownIn, ownMore: held.ownMore } : {}) }
      const before = held ?? this.sentByWorkspace.get(workspaceKey)?.get(key)
      return { ...seenOf(seen?.(id)), ...ownOf(before), ...(held?.carried ? { carried: true as const } : {}) }
    }
    let records = this.byWorkspace.get(workspaceKey)
    if (!records) {
      records = new Map()
      this.byWorkspace.set(workspaceKey, records)
    }
    // The leading-edge persistence decision: a key not yet journaled gets an
    // immediate IndexedDB write — otherwise the first record of a drag would
    // exist only in tab memory for up to the debounce window, and a hard kill
    // fires no pagehide. Re-records of already-journaled keys may coalesce.
    let newKeys = false

    for (const object of batch.objects ?? []) {
      const record: PendingObjectRecord = {
        workspaceKey,
        diagramId,
        space,
        revision,
        recordedAt: now,
        kind: 'object',
        id: object.id,
        position: { ...object.position },
        size: { ...object.size },
      }
      const key = recordKey(record)
      if (!records.has(key)) newKeys = true
      records.set(key, { ...record, ...seenBefore(key, object.id) })
      this.dropPassed(workspaceKey, key)
    }
    for (const group of batch.groups ?? []) {
      const record: PendingGroupRecord = {
        workspaceKey,
        diagramId,
        space,
        revision,
        recordedAt: now,
        kind: 'group',
        id: group.id,
        position: clonePosition(group.position),
        size: cloneSize(group.size),
        autoSize: group.autoSize,
      }
      const key = recordKey(record)
      if (!records.has(key)) newKeys = true
      records.set(key, { ...record, ...seenBefore(key, group.id) })
      if (group.position || group.size) this.dropPassed(workspaceKey, key)
    }
    for (const connection of batch.connections ?? []) {
      const record: PendingConnectionRecord = {
        workspaceKey,
        diagramId,
        space,
        revision,
        recordedAt: now,
        kind: 'connection',
        id: connection.id,
        data: { ...connection.data },
      }
      const key = recordKey(record)
      if (!records.has(key)) newKeys = true
      records.set(key, record)
    }
    for (const route of batch.lowerRoutes ?? []) {
      // A later edit of the same route replaces the record, and no longer knows
      // that the entry was new: the copy of the other space stays with it until
      // a server holds the entry.
      const sent = this.sentByWorkspace.get(workspaceKey)
      const heldKey = recordKey({ diagramId, space, kind: 'lowerRoute', id: route.pair })
      const held = records.get(heldKey) ?? sent?.get(heldKey)
      // The copy the OTHER space's record may carry is of this space, now
      // recorded: dropped, or it would come back where this edit cleared every
      // field. So a copy still held here is newer than that space's record.
      const twinKey = recordKey({ diagramId, space: space === '3d' ? '2d' : '3d', kind: 'lowerRoute', id: route.pair })
      for (const map of [records, sent]) {
        const twin = map?.get(twinKey)
        if (twin?.kind !== 'lowerRoute' || !twin.other) continue
        const { other: _obsolete, ...rest } = twin
        map!.set(twinKey, rest)
      }
      const other = route.other ?? (held?.kind === 'lowerRoute' ? held.other : undefined)
      const record: PendingLowerRouteRecord = {
        workspaceKey,
        diagramId,
        space,
        revision,
        recordedAt: now,
        kind: 'lowerRoute',
        id: route.pair,
        routing: cleanLowerRouting(route.routing),
        ...otherOf(other),
      }
      const key = recordKey(record)
      if (!records.has(key)) newKeys = true
      records.set(key, record)
    }
    // A new record of a key supersedes its SENT copy (latest-wins, as ever).
    for (const key of records.keys()) {
      if (records.get(key)!.revision === revision) this.forgetSent(workspaceKey, key)
    }
    return { revision, newKeys }
  }

  /** "Align 3D with 2D" of one diagram: its lines have no 3D route any more. A
   * record that still said otherwise — a 3D edit, or the 3D copy a 2D edit
   * carries — would bring one back on a board that is no longer arranged, with
   * the line's next edit or a repoint. SENT records included. */
  forgetRoutes3d(workspaceKey: string, diagramId: string): void {
    for (const records of [this.byWorkspace.get(workspaceKey), this.sentByWorkspace.get(workspaceKey)]) {
      if (!records) continue
      for (const [key, record] of records) {
        if (record.diagramId !== diagramId || record.kind !== 'lowerRoute') continue
        const { other, ...rest } = record
        records.set(key, record.space === '3d' ? { ...rest, routing: {}, ...otherOf(other) } : rest)
      }
    }
  }

  /** The store dropped the routes of these connections on this diagram (the line
   * is deleted, or an undo took its route away): nothing of them is owed any
   * more. A record kept would lay the route back on the store at the next
   * projection, and the next full write would store it for a line that is gone.
   * Only for what the store DROPPED: an undo gives back, and records again, what
   * the store held, so the record of a diagram that is not loaded stays. SENT
   * records included. Says whether there was one. */
  forgetRoutes(workspaceKey: string, diagramId: string, connectionIds: Iterable<string>): boolean {
    const records = this.byWorkspace.get(workspaceKey)
    let forgotten = false
    for (const id of connectionIds) {
      for (const space of ['2d', '3d'] as const) {
        const key = recordKey({ diagramId, space, kind: 'lowerRoute', id })
        if (records?.delete(key) || this.sentByWorkspace.get(workspaceKey)?.has(key)) forgotten = true
        this.forgetSent(workspaceKey, key)
      }
    }
    if (records?.size === 0) this.byWorkspace.delete(workspaceKey)
    return forgotten
  }

  /** an undo left the shape without a place of its own on this diagram:
   * the move it undoes is owed no more. Left there it would be written once the
   * document comes, put back in the next version, or offered for review.
   * `autoSizeToo`: the undo gave a group its automatic size back as well. */
  forgetPlace(workspaceKey: string, diagramId: string, space: PlacementLayoutSpace, id: string, autoSizeToo = false): boolean {
    const records = this.byWorkspace.get(workspaceKey)
    let forgotten = false
    for (const kind of ['object', 'group'] as const) {
      const key = recordKey({ diagramId, space, kind, id })
      const record = records?.get(key)
      if (record?.kind === 'group' && record.autoSize !== undefined && !autoSizeToo) records!.set(key, withoutPlace(record))
      else records?.delete(key)
      if (record || this.sentByWorkspace.get(workspaceKey)?.has(key) || this.passedByWorkspace.get(workspaceKey)?.has(key)) forgotten = true
      this.forgetSent(workspaceKey, key)
      this.dropPassed(workspaceKey, key)
    }
    if (records?.size === 0) this.byWorkspace.delete(workspaceKey)
    return forgotten
  }

  hasPending(workspaceKey: string, diagramId?: string): boolean {
    const records = this.byWorkspace.get(workspaceKey)
    if (!records) return false
    if (!diagramId) return records.size > 0
    for (const record of records.values()) if (record.diagramId === diagramId) return true
    return false
  }

  /** For the sync badge, so a hydrated off-active placement is counted and the
   * badge never reads "synced" over a non-empty journal. */
  pendingCount(workspaceKey: string): number {
    return (this.byWorkspace.get(workspaceKey)?.size ?? 0) + (this.passedByWorkspace.get(workspaceKey)?.size ?? 0)
  }

  /** The diagrams holding pending intents — the off-active drain's worklist. */
  pendingDiagramIds(workspaceKey: string): string[] {
    const records = this.byWorkspace.get(workspaceKey)
    if (!records) return []
    const ids = new Set<string>()
    for (const record of records.values()) ids.add(record.diagramId)
    return [...ids]
  }

  clearWorkspace(workspaceKey: string): void {
    this.byWorkspace.delete(workspaceKey)
    this.passedByWorkspace.delete(workspaceKey)
  }

  snapshot(workspaceKey: string, diagramId: string): PlacementIntentSnapshot | undefined {
    const records = this.recordsFor(workspaceKey, diagramId)
    if (records.length === 0) return undefined
    const objects: Array<PendingObjectPlacement & { space: PlacementLayoutSpace }> = []
    const groups: Array<PendingGroupPlacement & { space: PlacementLayoutSpace }> = []
    const connections: Array<PendingConnectionPlacement & { space: PlacementLayoutSpace }> = []
    const lowerRoutes: Array<PendingLowerRoutePlacement & { space: PlacementLayoutSpace }> = []
    let throughRevision = 0
    for (const record of records) {
      throughRevision = Math.max(throughRevision, record.revision)
      if (record.kind === 'object') {
        objects.push({ id: record.id, position: { ...record.position }, size: { ...record.size }, space: record.space })
      } else if (record.kind === 'group') {
        groups.push({
          id: record.id,
          position: clonePosition(record.position),
          size: cloneSize(record.size),
          autoSize: record.autoSize,
          space: record.space,
        })
      } else if (record.kind === 'lowerRoute') {
        lowerRoutes.push({ pair: record.id, routing: cleanLowerRouting(record.routing), ...otherOf(record.other), space: record.space })
      } else {
        connections.push({ id: record.id, data: { ...record.data }, space: record.space })
      }
    }
    return { throughRevision, objects, groups, connections, lowerRoutes }
  }

  /** Forget a diagram's records outright, SENT ones included — for a reason
   * that outlives the server's answer (the diagram is gone). A carrier's local
   * flush is NOT such a reason: that is {@link markSentWhere}. */
  acknowledge(workspaceKey: string, diagramId: string, throughRevision: number): void {
    this.acknowledgeWhere(workspaceKey, diagramId, throughRevision, () => true)
    for (const [key, record] of [...(this.passedByWorkspace.get(workspaceKey) ?? [])]) {
      if (record.diagramId === diagramId && record.revision <= throughRevision) this.dropPassed(workspaceKey, key)
    }
  }

  /** Selective acknowledgement (phase B): the off-active drain writes ONLY
   * object/pure-geometry-group records into the DiagramDoc — connection and
   * autoSize records target the model documents and must survive it. */
  acknowledgeWhere(
    workspaceKey: string,
    diagramId: string,
    throughRevision: number,
    include: (record: SerializedPlacementIntent) => boolean,
  ): void {
    const records = this.byWorkspace.get(workspaceKey)
    if (records) {
      for (const [key, record] of records) {
        if (record.diagramId === diagramId && record.revision <= throughRevision && include(record)) {
          records.delete(key)
        }
      }
      if (records.size === 0) this.byWorkspace.delete(workspaceKey)
    }
    for (const [key, record] of [...(this.sentByWorkspace.get(workspaceKey) ?? [])]) {
      if (record.diagramId === diagramId && record.revision <= throughRevision && include(record)) {
        this.forgetSent(workspaceKey, key)
      }
    }
  }

  /** The carriers just flushed locally: move the matching records to SENT
   * (same selection as `acknowledgeWhere`). */
  markSentWhere(
    workspaceKey: string,
    diagramId: string,
    throughRevision: number,
    include: (record: SerializedPlacementIntent) => boolean,
    mark: SentMark,
  ): void {
    const records = this.byWorkspace.get(workspaceKey)
    if (!records) return
    for (const [key, record] of [...records]) {
      if (record.diagramId !== diagramId || record.revision > throughRevision || !include(record)) continue
      records.delete(key)
      this.sentRecords(workspaceKey).set(key, { ...record, sent: cloneSentMark(mark) })
      this.sentAt.set(sentKey(workspaceKey, key), ++this.sentSequence)
    }
    if (records.size === 0) this.byWorkspace.delete(workspaceKey)
  }

  get sentSequenceNow(): number {
    return this.sentSequence
  }

  /** The named workspaces SENT records are tagged with (null excluded). */
  sentWorkspaces(workspaceKey: string): string[] {
    const workspaces = new Set<string>()
    for (const record of this.sentByWorkspace.get(workspaceKey)?.values() ?? []) {
      if (typeof record.sent?.workspace === 'string') workspaces.add(record.sent.workspace)
    }
    return [...workspaces]
  }

  sentCount(workspaceKey: string): number {
    return this.sentByWorkspace.get(workspaceKey)?.size ?? 0
  }

  /** One carrier per document, its latest capture (see the entity journal's
   * `sentCarriers`). */
  sentCarriers(
    workspaceKey: string,
    workspace: string | null,
    throughSequence: number = Number.POSITIVE_INFINITY,
  ): SentCarrier[] {
    const latest = new Map<string, { order: [number, number]; carrier: SentCarrier }>()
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
    return [...latest.values()].map(({ carrier }) => ({ documentId: carrier.documentId, heads: [...carrier.heads] }))
  }

  /** Same contract as the entity journal's `releaseSent`. */
  releaseSent(
    workspaceKey: string,
    workspace: string | null,
    durable: (carrier: SentCarrier) => boolean,
    throughSequence: number = Number.POSITIVE_INFINITY,
  ): number {
    let released = 0
    for (const [key, record] of [...(this.sentByWorkspace.get(workspaceKey) ?? [])]) {
      if (!releasableIn(record, workspace)) continue
      if ((this.sentAt.get(sentKey(workspaceKey, key)) ?? 0) > throughSequence) continue
      if (!record.sent!.carriers.every(durable)) continue
      this.forgetSent(workspaceKey, key)
      released += 1
    }
    return released
  }

  /**
   * A repoint (see the entity journal's `requeueSent`): put another named
   * workspace's SENT records back to PENDING for this diagram id in the
   * version `current` names now, with a fresh revision. Placements are
   * ABSOLUTE values, so their replay stays last-writer-wins: a carried record
   * whose shape someone moved in the new version since overwrites that move —
   * a narrower loss than geometry the user drew offline vanishing, and the
   * record holds no baseline to be conflict-averse with. Returns the diagram
   * ids that got records back.
   */
  requeueSent(workspaceKey: string, bootedWorkspace: string): string[] {
    const diagramIds = new Set<string>()
    for (const [key, record] of [...(this.sentByWorkspace.get(workspaceKey) ?? [])]) {
      const workspace = record.sent?.workspace ?? null
      if (workspace === null || workspace === bootedWorkspace) continue
      this.forgetSent(workspaceKey, key)
      const { sent: _sent, ...rest } = record
      let records = this.byWorkspace.get(workspaceKey)
      if (!records) {
        records = new Map()
        this.byWorkspace.set(workspaceKey, records)
      }
      if (records.has(key)) continue // a newer pending record already wins
      records.set(key, { ...rest, carried: true, revision: ++this.revision } as SerializedPlacementIntent)
      diagramIds.add(record.diagramId)
    }
    return [...diagramIds]
  }

  /** the places still to be written that this browser gave a diagram's
   * shapes. */
  placesFor(workspaceKey: string, diagramId: string, booted: string | null = null): PlacedShape[] {
    return this.recordsFor(workspaceKey, diagramId).flatMap((record) => (
      (record.kind === 'object' || record.kind === 'group')
        && record.position && record.size
        ? [{ kind: record.kind, id: record.id, space: record.space, position: record.position, size: record.size, at: record.recordedAt ?? 0, revision: record.revision, ...knownTo(record, booted) }]
        : []))
  }

  /** the shapes placed since `revision`, written or not (`2d:<id>`). */
  placedSince(workspaceKey: string, diagramId: string, revision: number): Set<string> {
    return new Set([this.byWorkspace, this.sentByWorkspace].flatMap((all) => [...(all.get(workspaceKey)?.values() ?? [])])
      .filter((record) => record.diagramId === diagramId && record.revision > revision && record.kind !== 'lowerRoute')
      .map(({ space, id }) => `${space}:${id}`))
  }

  /** the document has these now, though their gesture goes on (a drag in
   * 3D is written as it goes): the next version's may be copied from there. */
  noteWritten(workspaceKey: string, diagramId: string, throughRevision: number, workspace: string | null): void {
    const records = this.byWorkspace.get(workspaceKey)
    for (const [key, record] of records ?? []) {
      if (record.diagramId !== diagramId || record.revision > throughRevision) continue
      if ((record.kind !== 'object' && record.kind !== 'group') || !record.position || !record.size) continue
      const kept = keptOwn([...(record.own ?? []), { position: { ...record.position }, size: { ...record.size } }], record.ownMore)
      records!.set(key, { ...record, ...kept, ...(workspace ? { ownIn: workspace } : {}) })
    }
  }

  /** Someone gave these a place since: nothing is left to write of them, and
   * they wait for the review that offers them ({@link passedPlaces}). */
  passPlaces(workspaceKey: string, diagramId: string, places: readonly PlacedShape[]): void {
    const named = new Set(places.map(({ id, space, revision }) => `${space} ${id} ${revision}`))
    const theirs = (record: SerializedPlacementIntent) => (record.kind === 'object' || record.kind === 'group')
      && named.has(`${record.space} ${record.id} ${record.revision}`)
    for (const record of this.recordsFor(workspaceKey, diagramId)) {
      if (!theirs(record)) continue
      const { sent: _sent, ...rest } = record
      this.passedRecords(workspaceKey).set(recordKey(record), {
        ...rest, passed: true, ...(record.kind === 'group' ? { autoSize: undefined } : {}),
      } as SerializedPlacementIntent)
    }
    this.acknowledgeWhere(workspaceKey, diagramId, this.revision, (record) => theirs(record) && isDiagramDocPlacementRecord(record))
    // Whether a group sizes itself is the model's, and still to be written.
    const records = this.byWorkspace.get(workspaceKey)
    for (const [key, record] of records ?? []) {
      if (record.diagramId === diagramId && record.kind === 'group' && theirs(record)) {
        records!.set(key, withoutPlace(record))
      }
    }
  }

  /** Per diagram, the places a review must offer before they are forgotten. */
  passedPlaces(workspaceKey: string): Map<string, PlacedShape[]> {
    const places = new Map<string, PlacedShape[]>()
    for (const record of this.passedByWorkspace.get(workspaceKey)?.values() ?? []) {
      if ((record.kind !== 'object' && record.kind !== 'group') || !record.position || !record.size) continue
      const { kind, id, space, position, size, revision, diagramId } = record
      places.set(diagramId, [...(places.get(diagramId) ?? []), { kind, id, space, position, size, at: record.recordedAt ?? 0, revision, knew: [] }])
    }
    return places
  }

  /** Places another journal had, passed too: they wait here for the review. One
   * this journal still has to write, or holds a later place of, is left out. */
  addPassed(workspaceKey: string, diagramId: string, places: ReadonlyArray<Omit<PlacedShape, 'revision' | 'knew'>>): boolean {
    let added = false
    for (const { at, position, size, ...shape } of places) {
      const record = {
        ...shape, workspaceKey, diagramId, recordedAt: at, revision: ++this.revision, position: clonePosition(position), size: { ...size }, passed: true,
      } as SerializedPlacementIntent
      const key = recordKey(record)
      const held = this.byWorkspace.get(workspaceKey)?.get(key) ?? this.passedByWorkspace.get(workspaceKey)?.get(key)
      if (held && ((held.recordedAt ?? 0) >= at || ('position' in held && held.position?.x === position.x && held.position.y === position.y))) continue
      this.passedRecords(workspaceKey).set(key, record)
      added = true
    }
    return added
  }

  /** The review has these on disk. One moved again since is not named here. */
  forgetPassed(workspaceKey: string, diagramId: string, places: readonly PlacedShape[]): void {
    const named = new Set(places.map(({ id, space, revision }) => `${space} ${id} ${revision}`))
    for (const [key, record] of [...(this.passedByWorkspace.get(workspaceKey) ?? [])]) {
      if (record.diagramId === diagramId && named.has(`${record.space} ${record.id} ${record.revision}`)) this.dropPassed(workspaceKey, key)
    }
  }

  overlayProjection(
    workspaceKey: string,
    diagramId: string,
    projection: PlacementProjection,
  ): PlacementProjection {
    const records = this.recordsFor(workspaceKey, diagramId)
    if (records.length === 0) return projection

    let diagrams = projection.diagrams
    let groups = projection.groups
    let connections = projection.connections
    const diagram = diagrams.find((candidate) => candidate.id === diagramId)
    if (diagram) {
      const nextDiagram: Diagram = { ...diagram }
      let layouts = diagram.layouts
      let layouts3d = diagram.layouts3d
      let lowerRouting = diagram.lowerRouting
      for (const record of records) {
        if (record.kind === 'lowerRoute') {
          lowerRouting = {
            ...(lowerRouting ?? {}),
            [record.id]: withLowerRoutingForSpace(
              withOtherSpaceRouting(lowerRouting?.[record.id], record.other, record.space),
              record.routing,
              record.space,
            ),
          }
          continue
        }
        if (record.kind !== 'object' && record.kind !== 'group') continue
        const source = record.space === '3d' ? layouts3d : layouts
        const existing = source?.[record.id]
        const position = record.position ?? existing?.position
        const size = record.size ?? existing?.size
        if (!position || !size) continue
        const next = { position: { ...position }, size: { ...size } }
        if (record.space === '3d') layouts3d = { ...(layouts3d ?? {}), [record.id]: next }
        else layouts = { ...(layouts ?? {}), [record.id]: next }
      }
      nextDiagram.layouts = layouts
      if (layouts3d !== undefined) nextDiagram.layouts3d = layouts3d
      if (lowerRouting !== undefined) nextDiagram.lowerRouting = lowerRouting
      diagrams = diagrams.map((candidate) => candidate.id === diagramId ? nextDiagram : candidate)
    }

    const groupRecords = new Map(records.filter((record): record is PendingGroupRecord => record.kind === 'group').map((record) => [record.id, record]))
    if (groupRecords.size > 0) {
      groups = groups.map((group) => {
        const record = groupRecords.get(group.id)
        if (!record) return group
        return {
          ...group,
          ...(record.position ? { position: { ...record.position } } : {}),
          ...(record.size ? { size: { ...record.size } } : {}),
          ...(record.autoSize !== undefined ? { autoSize: record.autoSize } : {}),
        }
      })
    }

    const connectionRecords = new Map(records.filter((record): record is PendingConnectionRecord => record.kind === 'connection').map((record) => [record.id, record]))
    if (connectionRecords.size > 0) {
      connections = connections.map((connection) => {
        const record = connectionRecords.get(connection.id)
        return record ? { ...connection, ...record.data } : connection
      })
    }
    return { diagrams, groups, connections }
  }

  serialize(workspaceKey: string): SerializedPlacementIntent[] {
    return [
      ...(this.byWorkspace.get(workspaceKey)?.values() ?? []),
      ...(this.sentByWorkspace.get(workspaceKey)?.values() ?? []),
      ...(this.passedByWorkspace.get(workspaceKey)?.values() ?? []),
    ].map(cloneRecord)
  }

  hydrate(workspaceKey: string, serialized: readonly SerializedPlacementIntent[] | undefined): void {
    if (!serialized?.length) return
    let records = this.byWorkspace.get(workspaceKey)
    if (!records) {
      records = new Map()
      this.byWorkspace.set(workspaceKey, records)
    }
    for (const source of serialized) {
      if (source.workspaceKey !== workspaceKey) continue
      const key = recordKey(source)
      // Cross-tab recency: revisions from different tabs are incomparable
      // counters, so a key collision is decided by wall clock first, revision
      // as the same-tab tiebreak — otherwise the LAST-ADOPTED tab's geometry
      // would win regardless of age. A key lives in ONE stage.
      // Legacy v1 records carry no recordedAt and rank oldest.
      const existing = records.get(key) ?? this.sentByWorkspace.get(workspaceKey)?.get(key)
      // beside the others of its key, unless the shape was moved again.
      if (source.passed) {
        const held = this.passedByWorkspace.get(workspaceKey)?.get(key)
        const at = source.recordedAt ?? 0
        if ((existing && (existing.recordedAt ?? 0) > at) || (held && (held.recordedAt ?? 0) >= at)) continue
        const { sent: _sent, ...rest } = source
        this.passedRecords(workspaceKey).set(key, cloneRecord(rest as SerializedPlacementIntent))
        this.revision = Math.max(this.revision, source.revision)
        continue
      }
      if ((this.passedByWorkspace.get(workspaceKey)?.get(key)?.recordedAt ?? Infinity) < (source.recordedAt ?? 0)) this.dropPassed(workspaceKey, key)
      if (existing) {
        const sourceAt = source.recordedAt ?? 0
        const existingAt = existing.recordedAt ?? 0
        const newer = sourceAt !== existingAt
          ? sourceAt > existingAt
          : source.revision > existing.revision
        if (!newer) continue
      }
      // Validated before the clone, which would throw on it; a malformed mark
      // keeps the record PENDING, what it was before the stage existed.
      const { sent: mark, ...unmarked } = source
      const record = cloneRecord((isSentMark(mark) ? source : unmarked) as SerializedPlacementIntent)
      if (record.sent) {
        records.delete(key)
        this.sentRecords(workspaceKey).set(key, record)
      } else {
        this.forgetSent(workspaceKey, key)
        records.set(key, record)
      }
      this.revision = Math.max(this.revision, record.revision)
    }
  }

  /** drop from memory the records a `current` session adopted
   * from a deep link of a version other than `workspace` (pinned): their copy
   * stays in that version's namespace, and holding them would carry them into
   * `workspace`. Returns how many. */
  forgetPinnedElsewhere(workspaceKey: string, workspace: string): number {
    let dropped = 0
    const records = this.byWorkspace.get(workspaceKey)
    for (const [key, record] of [...(records ?? [])]) {
      if (pinnedElsewhere(record, workspace)) { records!.delete(key); dropped++ }
    }
    if (records?.size === 0) this.byWorkspace.delete(workspaceKey)
    for (const [key, record] of [...(this.sentByWorkspace.get(workspaceKey) ?? [])]) {
      if (pinnedElsewhere(record, workspace)) { this.forgetSent(workspaceKey, key); dropped++ }
    }
    for (const [key, record] of [...(this.passedByWorkspace.get(workspaceKey) ?? [])]) {
      if (pinnedElsewhere(record, workspace)) { this.dropPassed(workspaceKey, key); dropped++ }
    }
    return dropped
  }

  private recordsFor(workspaceKey: string, diagramId: string): SerializedPlacementIntent[] {
    // In the order of the edits: a copy one record carries fills what an older one
    // of that space left empty. The Map's is not that order after a repoint or the
    // adoption of another tab's journal.
    return [...(this.byWorkspace.get(workspaceKey)?.values() ?? [])]
      .filter((record) => record.diagramId === diagramId)
      .sort((a, b) => (a.recordedAt ?? 0) - (b.recordedAt ?? 0) || a.revision - b.revision)
  }

  private sentRecords(workspaceKey: string): Map<string, SerializedPlacementIntent> {
    let records = this.sentByWorkspace.get(workspaceKey)
    if (!records) {
      records = new Map()
      this.sentByWorkspace.set(workspaceKey, records)
    }
    return records
  }

  private passedRecords(workspaceKey: string): Map<string, SerializedPlacementIntent> {
    let records = this.passedByWorkspace.get(workspaceKey)
    if (!records) {
      records = new Map()
      this.passedByWorkspace.set(workspaceKey, records)
    }
    return records
  }

  private dropPassed(workspaceKey: string, key: string): void {
    const records = this.passedByWorkspace.get(workspaceKey)
    if (records?.delete(key) && records.size === 0) this.passedByWorkspace.delete(workspaceKey)
  }

  private forgetSent(workspaceKey: string, key: string): void {
    this.sentAt.delete(sentKey(workspaceKey, key))
    const records = this.sentByWorkspace.get(workspaceKey)
    if (!records?.delete(key)) return
    if (records.size === 0) this.sentByWorkspace.delete(workspaceKey)
  }
}

function pinnedElsewhere(record: unknown, workspace: string): boolean {
  const pin = (record as Record<string, unknown> | null)?.[PINNED_WORKSPACE_FIELD]
  return typeof pin === 'string' && pin !== workspace
}

function sentKey(workspaceKey: string, key: string): string {
  return `${workspaceKey}\u0000${key}`
}

function releasableIn(record: SerializedPlacementIntent, workspace: string | null): boolean {
  const tag = record.sent?.workspace
  return record.sent !== undefined && (tag === workspace || tag === null)
}

export const pendingPlacementIntents = new PendingPlacementIntents()

export async function hydratePlacementIntents(
  store: KvStore,
  workspaceKey: string,
): Promise<void> {
  // Our own namespace first (a reload's previous key is adopted through the
  // registry like any crashed sibling's), then the legacy v1 single key.
  await adoptTabJournalNamespace<SerializedPlacementIntent>({
    store,
    registryKey: REGISTRY_KEY,
    keyOfTab: tabStorageKey,
    ownTabId: entityIntentTabId,
    includeSelf: true,
    hydrate: (entries) => pendingPlacementIntents.hydrate(workspaceKey, rekeyJournalEntries(entries, workspaceKey, store.namespace)),
    rehome: () => persistPlacementIntents(store, workspaceKey),
    contentEquals: deepEqualPlain,
  })
  await adoptSingleKeyLegacyJournal<SerializedPlacementIntent>({
    store,
    legacyKey: LEGACY_V1_KEY,
    hydrate: (entries) => pendingPlacementIntents.hydrate(workspaceKey, rekeyJournalEntries(entries, workspaceKey, store.namespace)),
    rehome: () => persistPlacementIntents(store, workspaceKey),
    contentEquals: deepEqualPlain,
  })
}

export async function persistPlacementIntents(
  store: KvStore,
  workspaceKey: string,
): Promise<void> {
  // the durability-journal namespace fix (architect R3-1): a write armed by an earlier session of the
  // active ref, into a namespace it is no longer bound to, is dropped.
  if (isStaleDurabilityStore(store, workspaceKey)) return
  const serialized = pendingPlacementIntents.serialize(workspaceKey)
  // Own tab key only, registry mutations atomic — with one shared key and a
  // plain set/del of THIS tab's serialization, a clean sibling tab would erase
  // another tab's journal from disk entirely.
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

/** Persist NOW — the leading edge for a key not yet journaled (a hard kill
 * fires no pagehide, so the debounce alone is not enough). */
export function persistPlacementIntentsNow(store: KvStore, workspaceKey: string): void {
  const pending = persistTimers.get(workspaceKey)
  if (pending) clearTimeout(pending.timer)
  persistTimers.delete(workspaceKey)
  void persistPlacementIntents(store, workspaceKey).catch((error) => {
    console.warn('pending placement persistence failed', error)
  })
}

/** Coalesce rapid 3D pointer updates into one small IndexedDB latest-state write. */
export function schedulePersistPlacementIntents(
  store: KvStore,
  workspaceKey: string,
  delayMs = 50,
): void {
  const pending = persistTimers.get(workspaceKey)
  if (pending) clearTimeout(pending.timer)
  const now = Date.now()
  const pendingSince = pending?.pendingSince ?? now
  const maxWaitRemaining = Math.max(0, PERSIST_MAX_WAIT_MS - (now - pendingSince))
  const timer = setTimeout(() => {
    persistTimers.delete(workspaceKey)
    void persistPlacementIntents(store, workspaceKey).catch((error) => {
      console.warn('pending placement persistence failed', error)
    })
  }, Math.min(delayMs, maxWaitRemaining))
  persistTimers.set(workspaceKey, { store, timer, pendingSince })
}

export async function flushPlacementIntentPersistence(
  store: KvStore,
  workspaceKey: string,
): Promise<void> {
  const pending = persistTimers.get(workspaceKey)
  if (pending) clearTimeout(pending.timer)
  persistTimers.delete(workspaceKey)
  await persistPlacementIntents(store, workspaceKey)
}
