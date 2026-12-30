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

import type { C4Object, Comment, Connection, DecisionRecord, Diagram, Domain, Flow, Group } from '../../types'
import { getDiagramIndex, useModelStore } from '../../stores/modelStore'
import { useUIStore } from '../../stores/uiStore'
import { useEpochOverridesStore, type ReapplyRefusal } from '../../stores/epochOverridesStore'
import { undoHistory } from '../history/undoHistory'
import { openEntityInDiagram } from '../entityUsage'
import { workspaceKvStore } from '../modelQuery/kvStore'
import {
  defaultChecked, fetchOverrides, heldDeleteOf, isReapplyMessage, MEMBER_COLLECTIONS, memberOf, missingDiagramOf, overrideTarget, placesOf, planReapply, reapplyMessage, resolveOverrides, rowStatuses, UNDOABLE_OVERRIDE_COLLECTIONS,
  toggleChecked, type DiagramPlaces, type EntityGroup, type OverrideCollection, type OverrideRow, type ReapplyPlan, type ReplicaView, type ResolveRequest,
} from './epochOverrides'
import {
  decideRepointOverrides, loadRepointOverrides, revertRepointOverrides, type RepointOverrideRow,
} from './repointOverrides'
import type { DiagramMembers } from './diagramMemberHistory'

/**
 * The batch re-apply's EFFECTS: fetching the tab's own pending
 * override rows, the panel's selection, "Show in diagram", the ONE re-apply
 * edit and its resolution by batch id, the undo that returns the rows to
 * pending, and the crash journal. The bridge supplies the ports
 * (`EpochOverridePorts`, wired by `installEpochOverrides`) — installed only
 * on a workspace with epochs, refreshed at install and after a hop, never
 * on a timer.
 */
export interface EpochOverridePorts {
  /** Whether the server is asked for this profile's override rows.
   * False on a workspace without epochs: this browser's repoint
   * rows (`repointOverrides.ts`) are offered there, and the values the server
   * kept from a duplicate. Absent: asked. */
  serverRows?(): boolean
  /** This browser profile's actors — read again at each refresh (another
   * tab of the profile records its own). */
  actorIds(): string[] | Promise<string[]>
  /** False while an epoch hop runs (latch, paused or deferred writes): a
   * re-apply flushed then could land on the epoch being left. */
  writable(): boolean
  /** Flush what is pending now (untagged), so the next flush holds only the batch. */
  flushPending(): void
  /** Flush the pending write with every Automerge change carrying `message`;
   * answers the documents those changes went to (the batch's CARRIERS). */
  flushTagged(message: string): string[]
  /** Resolves true once every carrier is durable on the server (only them:
   * the rest of the ledger is not the batch's business). */
  whenDurable(carriers: readonly string[], timeoutMs: number): Promise<boolean>
  /** The changes, in the documents this tab projects, whose message matches. */
  changesWithMessage(match: (message: string) => boolean): Array<{ documentId: string; actor: string }>
  /** Whether none of these documents is still owed to the server. */
  carriersDurable(documentIds: readonly string[]): boolean
  /** The heads of these documents now (journaled after the tagged flush). */
  carrierHeads(documentIds: readonly string[]): Array<{ documentId: string; heads: string[] }>
  /** Whether the SERVER holds these heads (a roll copies the
   * batch's changes into the new epoch WITHOUT their message; the old
   * documents' heads still say whether the batch was written). From the
   * `acknowledgeDurableDocumentHeads` answers, one per document:
   *  - `true`: EVERY document answered `durable: true`;
   *  - `'retired'`: every document answered either
   *    `durable: true` or `epochRetired: true`, and at least one the latter —
   *    a retired document's heads are no longer checked by the server, but
   *    its epoch was forwarded before it was retired;
   *  - `false`: otherwise (a document neither durable nor retired, a missing
   *    answer, or an empty list). */
  serverHolds(heads: ReadonlyArray<{ documentId: string; heads: string[] }>): Promise<boolean | 'retired'>
  /** Boot-from-server: entities the store's window lacks, read
   * from the server read model. Absent: the store is the whole model. */
  fetchEntities?(collection: OverrideCollection, ids: string[]): Promise<Map<string, Record<string, unknown>>>
  /** Boot-from-server: put a fetched entity in the window so it can be edited. */
  seedForEdit?(collection: OverrideCollection, entity: Record<string, unknown>): void
  /** Boot-from-server: every connection touching the object NOW
   * (server projection under the absence proof, joined with the tab's own
   * overlay), or null when that cannot be told. Absent: the store is the whole
   * model and is read instead. */
  incidentConnections?(objectId: string): Promise<Array<Record<string, unknown>> | null>
  /** What a diagram lists now, open or not; null when it cannot be told. */
  diagramMembers?(diagramId: string): Promise<DiagramMembers | null>
  /** Journal these as gestures the user makes now. True once they are
   * on this browser's disk: from there they are written, and counted by the
   * badge, like any other gesture. */
  applyMembers?(members: ReapplyPlan['members']): Promise<boolean>
  /** where a diagram's shapes are now, open or not; null: cannot be told. */
  diagramPlaces?(diagramId: string): Promise<DiagramPlaces | null>
  /** give these shapes the user's places, as moves of now. The rows
   * whose places are on this browser's disk: a diagram that cannot be read
   * holds back its own only. */
  applyPlaces?(places: ReapplyPlan['places']): Promise<string[]>
}

/**
 * The crash journal: ONE SLOT PER BATCH, as one KV
 * record `batchId → JournaledBatch` — a redo no longer overwrites the journal
 * of another batch still waiting. Every change is ONE atomic `update` of that
 * record touching only its own batch's slot: an
 * undo dropping its batch can never erase the journal of a batch re-applied
 * right after, in this tab or another. One record rather than one key per
 * batch: listing keys is a `scanPrefix`, a scan of the whole database.
 */
const JOURNAL_KEY = 'epoch-reapply-batches:v2'
/** The single-slot journal of earlier builds: read once, moved into its slot. */
const LEGACY_JOURNAL_KEY = 'epoch-reapply-batch:v1'
type Journal = Record<string, JournaledBatch>
const DURABLE_TIMEOUT_MS = 30_000
/** A journaled batch whose message is found but whose carriers stay owed is
 * kept this many reviews before it is given up (its rows are offered again). */
const JOURNAL_MAX_ATTEMPTS = 5

/** How long a review waits, again, for an in-session batch whose first wait
 * ran out. */
const RECOVERY_WAIT_MS = 5_000

interface JournaledBatch {
  batchId: string
  reapplied: string[]
  dismissed: string[]
  attempts?: number
  /** The documents the tagged flush wrote, with their heads right after it. */
  carriers?: Array<{ documentId: string; heads: string[] }>
}

let ports: EpochOverridePorts | null = null
let refreshing: Promise<void> | null = null
/** Identity of the refresh `refreshing` holds (only it clears the slot). */
let refreshingToken: object | null = null
/** Batches whose own path is still waiting to resolve them (a re-apply or a
 * redo): the recovery leaves them alone. */
const resolvingInFlight = new Set<string>()
let fetchController: AbortController | null = null
let untag: (() => void) | null = null
/** batch id → its rows, for the undo hook and a redo under a new id. Set
 * BEFORE any await. */
const batches = new Map<string, JournaledBatch>()
/** Batches undone before their resolve: never resolved. */
const undoneBeforeResolve = new Set<string>()
/** Batches whose redo was refused during a hop: the undo that cancels it is
 * this module's, not the user's. */
const cancellingRedo = new Set<string>()
/** Entities fetched from the server read model for the panel. */
const noFetchedEntities = (): Record<OverrideCollection, Map<string, Record<string, unknown>>> => ({
  objects: new Map(), connections: new Map(), groups: new Map(),
  comments: new Map(), flows: new Map(), diagrams: new Map(), domains: new Map(), decisionRecords: new Map(),
})
let fetchedEntities = noFetchedEntities()
/** the server's pending rows and this browser's repoint rows, merged
 * into one review. */
let serverRowsHeld: OverrideRow[] = []
let repointRowsHeld: RepointOverrideRow[] = []
/** Bumped by every publish: a refresh that read the store BEFORE a publish
 * must not put its older list back (correctness review B4, the default-version carry work). */
let repointPublishes = 0
/** Per resolved batch, what it decided of the repoint rows (their undo puts
 * them back) and whether it resolved server rows too. */
const decidedBatches = new Map<string, { local: RepointOverrideRow[]; server: boolean }>()

const isRepointId = (id: string): boolean => id.startsWith('repoint|')

function mergedRows(): OverrideRow[] {
  return [...serverRowsHeld, ...repointRowsHeld]
}

/**
 * re-applied or discarded rows leave the review. The repoint rows are
 * this browser's, decided in its own store; the server's go to its route —
 * asked only when the batch holds some.
 */
async function resolveRows(request: ResolveRequest): Promise<void> {
  if ('revert' in request) {
    const decided = decidedBatches.get(request.revert)
    decidedBatches.delete(request.revert)
    if (decided) await revertRepointOverrides(workspaceKvStore(), decided.local)
    // A workspace without epochs has only those this batch decided.
    if (decided ? decided.server : ports?.serverRows?.() !== false) await resolveOverrides(request)
    return
  }
  const local = [...request.reapplied, ...request.dismissed].filter(isRepointId)
  const byId = new Map(repointRowsHeld.map((row) => [row.id, row]))
  await decideRepointOverrides(workspaceKvStore(), local)
  const reapplied = request.reapplied.filter((id) => !isRepointId(id))
  const dismissed = request.dismissed.filter((id) => !isRepointId(id))
  const server = reapplied.length + dismissed.length > 0
  const reappliedIds = new Set(request.reapplied)
  const revertible = (row: RepointOverrideRow): boolean => {
    if (!reappliedIds.has(row.id)) return true
    const t = overrideTarget(row)
    return !t || UNDOABLE_OVERRIDE_COLLECTIONS.has(t.collection)
  }
  decidedBatches.set(request.batchId, {
    local: local.map((id) => byId.get(id)).filter((row): row is RepointOverrideRow => !!row && revertible(row)),
    server,
  })
  if (server) await resolveOverrides({ batchId: request.batchId, reapplied, dismissed })
}

/**
 * the bridge recorded repoint rows (`overridesRecorded`): they join the
 * review at once, without waiting for a refresh. Works with or without the
 * ports installed: offering is never gated on the epoch capability.
 */
export function publishRepointRows(rows: readonly RepointOverrideRow[]): void {
  repointPublishes += 1
  repointRowsHeld = [...rows]
  applyRows(mergedRows())
  // Off the window (boot-from-server: Model Objects with no diagram open),
  // an object is judged « changed since » until it is read: read it, then the
  // rows the user has not touched take their default (checked) — measured in
  // the browser: « Re-apply 0 edits » on the typed text otherwise.
  if (ports?.fetchEntities || ports?.incidentConnections || ports?.diagramPlaces) {
    void fetchMissingEntities(mergedRows()).then(() => { if (ports) applyRows(mergedRows()) }, () => undefined)
  }
}

function replica(): ReplicaView {
  const s = useModelStore.getState()
  const index = <T extends { id: string }>(list: readonly T[] | undefined) =>
    new Map((list ?? []).map((e) => [e.id, e as unknown as Record<string, unknown>]))
  const lookups: Record<OverrideCollection, Map<string, Record<string, unknown>>> = {
    objects: index(s.objects), connections: index(s.connections), groups: index(s.groups),
    comments: index(s.comments), flows: index(s.flows), diagrams: index(s.diagrams), domains: index(s.domains),
    decisionRecords: index(s.decisionRecords),
  }
  return {
    entity: (collection, id) => lookups[collection].get(id) ?? fetchedEntities[collection].get(id),
    activeDiagramId: s.currentDiagramId ?? null,
    members: (diagramId) => memberLists.get(diagramId) ?? undefined,
    places: (diagramId) => (diagramId === s.currentDiagramId ? s.diagrams.find((d) => d.id === diagramId) : undefined)
      ?? placesHeld.get(diagramId) ?? undefined,
  }
}

/** per diagram named by a row of places, its shapes as last read. */
let placesHeld = new Map<string, DiagramPlaces | null>()

/** Per diagram named by a member row, its lists as last read; null
 * when they could not be. */
let memberLists = new Map<string, DiagramMembers | null>()

/** A row whose re-apply takes connections along: their list is read again,
 * and must be the one the review named. */
function takesConnections(row: OverrideRow): boolean {
  const member = memberOf(row)
  return (heldDeleteOf(row) !== null && row.path?.[0] !== 'connections') || (member !== null && !member.present && member.list !== 'connectionIds')
}

/**
 * Per held object delete, the connections touching the object as last
 * read from the server (boot-from-server), null when that could not be told.
 * The resident store is read live instead (`incidentNow`).
 */
let heldIncident = new Map<string, Array<Record<string, unknown>> | null>()

async function readHeldIncident(rows: readonly OverrideRow[]): Promise<void> {
  const lists = new Map<string, DiagramMembers | null>()
  for (const diagramId of new Set(rows.flatMap((row) => memberOf(row)?.diagramId ?? []))) {
    lists.set(diagramId, await ports?.diagramMembers?.(diagramId).catch(() => null) ?? null)
  }
  memberLists = lists
  const places = new Map<string, DiagramPlaces | null>()
  for (const diagramId of new Set(rows.flatMap((row) => placesOf(row)?.diagramId ?? []))) {
    places.set(diagramId, await ports?.diagramPlaces?.(diagramId).catch(() => null) ?? null)
  }
  placesHeld = places
  const port = ports?.incidentConnections
  if (!port) return
  const next = new Map(heldIncident)
  for (const entityId of new Set(rows.filter(takesConnections).flatMap((row) => row.entityId ?? []))) {
    next.set(entityId, await port(entityId).catch(() => null))
  }
  heldIncident = next
}

/** The connections a row's re-apply would take along now; null: unknown. A
 * member leaves its diagram with the connections drawn THERE. */
function takenNow(row: OverrideRow): Array<Record<string, unknown>> | null {
  const incident = row.entityId ? incidentNow(row.entityId) : null
  const member = memberOf(row)
  if (!member || !incident) return incident
  const drawn = memberLists.get(member.diagramId)
  // Nothing drawn there: no connection to compare.
  return drawn ? incident.filter((c) => drawn.connectionIds.includes(String(c.id))) : null
}

/** The connections touching `objectId` now, as this tab can tell; null: unknown. */
function incidentNow(objectId: string): Array<Record<string, unknown>> | null {
  if (ports?.incidentConnections) return heldIncident.get(objectId) ?? null
  // Boot-from-server (the window lacks part of the model, `fetchEntities`)
  // without a way to ask the server: the window's list is not the list, and
  // a delete consented on it would orphan a connection off the window.
  // Cannot be told: the row is pulled, nothing deleted.
  if (ports?.fetchEntities) return null
  return useModelStore.getState().connections
    // Derived roll-up edges are not connections anyone drew.
    .filter((c) => c.kind !== 'lower' && (c.fromId === objectId || c.toId === objectId)) as unknown as Array<Record<string, unknown>>
}

/** What the review names for a held delete: the connections to its object
 * now when known, else as recorded. Sorted by id. */
export function heldConnectionsNow(row: OverrideRow): Array<{ id: string; fromId: string; toId: string; label?: string }> {
  if (!takesConnections(row)) return []
  const recorded = heldDeleteOf(row)?.connections ?? memberOf(row)?.connections ?? []
  const now = takenNow(row)
  const list = now
    ? now.map((c) => ({ id: String(c.id), fromId: String(c.fromId), toId: String(c.toId), ...(c.label ? { label: String(c.label) } : {}) }))
    : recorded
  return [...list].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
}

/** The list the review last DISPLAYED for each held row — the one the
 * author consents to by re-applying. A row never displayed (re-applied from
 * the strip) consents to the list as recorded. */
let heldShown = new Map<string, ReadonlySet<string>>()

/** `heldConnectionsNow`, for the review's display: remembered as shown. */
export function heldConnectionsShown(row: OverrideRow): ReturnType<typeof heldConnectionsNow> {
  const list = heldConnectionsNow(row)
  heldShown.set(row.id, new Set(list.map((c) => c.id)))
  return list
}

/**
 * A held delete is re-applied
 * against the connections to its object AT THE CLICK — a compare-and-set on
 * the list the review showed (`shown`). Unknown now, or a connection the
 * review did not name: the row is pulled, unchecked, and named again with the
 * list as it is. Otherwise the delete takes exactly the connections there now.
 */
function checkHeldDeletes(
  plan: ReturnType<typeof planReapply>, rows: readonly OverrideRow[], shown: ReadonlyMap<string, ReadonlySet<string>>,
): ReturnType<typeof planReapply> {
  if (plan.deletes.length === 0) return plan
  const pulled: string[] = []
  const deletes: typeof plan.deletes = []
  const decided = new Set<string>()
  for (const held of plan.deletes) {
    if (decided.has(held.id)) continue
    decided.add(held.id)
    // A connection takes nothing along.
    if (held.alone) { deletes.push(held); continue }
    // Every re-applied row of this object (two sessions may hold the same
    // delete): each must have named the list as it is.
    const heldRows = rows.filter((r) => r.entityId === held.id && heldDeleteOf(r) && plan.reapplied.includes(r.id))
    const now = incidentNow(held.id)
    const consented = heldRows.length > 0 && now !== null && heldRows.every((r) => {
      const named = shown.get(r.id)
      return named !== undefined && now.every((c) => named.has(String(c.id)))
    })
    if (!consented || !now) {
      pulled.push(...heldRows.map((r) => r.id))
      continue
    }
    deletes.push({ id: held.id, connectionIds: now.map((c) => String(c.id)) })
  }
  if (pulled.length === 0) return { ...plan, deletes }
  return { ...plan, deletes, reapplied: plan.reapplied.filter((id) => !pulled.includes(id)), pulled: [...plan.pulled, ...pulled] }
}

/** The same compare-and-set for a member taken off a diagram. */
function checkMembers(
  plan: ReapplyPlan, rows: readonly OverrideRow[], shown: ReadonlyMap<string, ReadonlySet<string>>,
): ReapplyPlan {
  const byId = new Map(rows.map((row) => [row.id, row]))
  const pulled: string[] = []
  const members = plan.members.flatMap((member) => {
    const row = byId.get(member.rowId)!
    if (!takesConnections(row)) return [{ ...member, connectionIds: [] }]
    const now = takenNow(row)
    const named = shown.get(row.id)
    if (!now || !named || now.some((c) => !named.has(String(c.id)))) {
      pulled.push(row.id)
      return []
    }
    return [{ ...member, connectionIds: now.map((c) => String(c.id)) }]
  })
  return { ...plan, members, reapplied: plan.reapplied.filter((id) => !pulled.includes(id)), pulled: [...plan.pulled, ...pulled] }
}

/** Boot-from-server: read the targeted entities the window lacks. */
async function fetchMissingEntities(rows: readonly OverrideRow[]): Promise<void> {
  if (!ports?.fetchEntities) {
    // The resident path has no window to complete, but its held
    // deletes are named with the list as the server and the store give it
    // now (`incidentNow` reads only this once the port exists).
    if (ports?.incidentConnections || ports?.diagramMembers || ports?.diagramPlaces) await readHeldIncident(rows)
    return
  }
  await readHeldIncident(rows)
  const s = useModelStore.getState()
  const present = {
    objects: new Set(s.objects.map((o) => o.id)), connections: new Set(s.connections.map((c) => c.id)), groups: new Set(s.groups.map((g) => g.id)),
  }
  const missing: Record<'objects' | 'connections' | 'groups', Set<string>> = { objects: new Set(), connections: new Set(), groups: new Set() }
  for (const row of rows) {
    const member = memberOf(row)
    const t = member && row.entityId ? { collection: MEMBER_COLLECTIONS[member.list], entityId: row.entityId } : overrideTarget(row)
    if (t && (t.collection === 'objects' || t.collection === 'connections' || t.collection === 'groups') && !present[t.collection].has(t.entityId)) {
      missing[t.collection].add(t.entityId)
    }
    // A held delete names the far ends of its connections.
    for (const connection of heldConnectionsNow(row)) {
      for (const end of [connection.fromId, connection.toId]) if (!present.objects.has(end)) missing.objects.add(end)
    }
  }
  const next = noFetchedEntities()
  for (const collection of ['objects', 'connections', 'groups'] as const) {
    if (missing[collection].size > 0) next[collection] = await ports.fetchEntities(collection, [...missing[collection]])
  }
  fetchedEntities = next
}

function applyRows(rows: OverrideRow[]): void {
  const store = useEpochOverridesStore.getState()
  const statuses = rowStatuses(rows, replica())
  const defaults = defaultChecked(rows, statuses)
  const live = new Set(rows.map((r) => r.id))
  // A user's choice survives a refresh; a NEW row takes the default (checked).
  const checked = new Set<string>()
  for (const row of rows) {
    if (store.touched.has(row.id)) { if (store.checked.has(row.id)) checked.add(row.id) } else if (defaults.has(row.id)) checked.add(row.id)
  }
  useEpochOverridesStore.setState({
    rows,
    statuses,
    checked,
    touched: new Set([...store.touched].filter((id) => live.has(id))),
    pulled: new Set([...store.pulled].filter((id) => live.has(id))),
    noticeCollapsed: rows.length === 0 ? false : store.noticeCollapsed,
    panelOpen: rows.length === 0 ? false : store.panelOpen,
    highlight: rows.length === 0 ? false : store.highlight,
  })
}

/** Recompute the statuses against the replica (it changes under the panel). */
export function recomputeStatuses(): void {
  const { rows } = useEpochOverridesStore.getState()
  // The statuses AND the default selection of the rows the user has not
  // touched: a row that became applicable (its entity read, its diagram
  // opened) is checked, as the field-merge rule asks; a choice the user made is kept.
  if (rows.length > 0) applyRows(rows)
}

/** Write this batch's slot (a copy: what is stored is what it is now). */
function journalWrite(batch: JournaledBatch): Promise<void> {
  const copy: JournaledBatch = { ...batch }
  return workspaceKvStore().update<Journal>(JOURNAL_KEY, (old) => ({ ...(old ?? {}), [copy.batchId]: copy }))
}

/** Drop THIS batch's slot, atomically, and nothing else (an undone batch must
 * never be resolved by a later recovery). */
function journalDrop(batchId: string): Promise<void> {
  return workspaceKvStore().update<Journal>(JOURNAL_KEY, (old) => {
    const rest: Journal = { ...(old ?? {}) }
    delete rest[batchId]
    return rest
  }).catch(() => undefined)
}

/** Count a review of a batch still owed; given up after JOURNAL_MAX_ATTEMPTS.
 * Only a slot still there is counted (never re-created after a drop). */
function journalCountAttempt(journaled: JournaledBatch): Promise<void> {
  const attempts = (journaled.attempts ?? 0) + 1
  if (attempts >= JOURNAL_MAX_ATTEMPTS) return journalDrop(journaled.batchId)
  return workspaceKvStore().update<Journal>(JOURNAL_KEY, (old) => {
    const slot = old?.[journaled.batchId]
    return slot ? { ...old, [journaled.batchId]: { ...slot, attempts } } : (old ?? {})
  }).catch(() => undefined)
}

/** Every journaled batch (the legacy single slot moved into its own first). */
async function journaledBatches(): Promise<JournaledBatch[]> {
  const store = workspaceKvStore()
  const legacy = await store.get<JournaledBatch>(LEGACY_JOURNAL_KEY).catch(() => undefined)
  if (legacy && typeof legacy.batchId === 'string') {
    await store.update<Journal>(JOURNAL_KEY, (old) => (old?.[legacy.batchId] ? old : { ...(old ?? {}), [legacy.batchId]: legacy }))
      .then(() => store.del(LEGACY_JOURNAL_KEY))
      .catch(() => undefined)
  }
  const journal = await store.get<Journal>(JOURNAL_KEY).catch(() => undefined)
  return Object.values(journal ?? {}).filter((b): b is JournaledBatch => typeof b?.batchId === 'string')
}

async function resolveJournaled(journaled: JournaledBatch): Promise<void> {
  await resolveRows({ batchId: journaled.batchId, reapplied: journaled.reapplied, dismissed: journaled.dismissed })
  batches.set(journaled.batchId, journaled)
  useEpochOverridesStore.setState({ lastBatch: journaled })
  await journalDrop(journaled.batchId)
}

/**
 * A JOURNALED batch not resolved yet: after a crash, or in this session when
 * its wait for durability ran out. Recognised by its MESSAGE, never by value
 * (the ABA case), and resolved only once what carries it is
 * durable on the server. Never while a re-apply runs, never a
 * batch whose own path still waits, never an UNDONE one.
 *  - in this session: the wait is run again, briefly;
 *  - message found, carriers durable → resolved;
 *  - message found, carriers still owed → kept, attempt counted;
 *  - message NOT found: a roll may have copied the changes into the new epoch
 *    without their message — the journaled carrier heads say
 *    whether the batch was written: the server holds them → resolved; their
 *    epoch is RETIRED → resolved too, as written: a retired
 *    epoch was forwarded before it was retired, so offering the rows again
 *    would re-apply a batch already in the current epoch (a batch that never
 *    reached the server before the retirement is in the hop's retired export,
 *    where its differences are offered); it does not (or none were journaled:
 *    the crash came before the flush) → the slot is dropped and the rows are
 *    offered again.
 * Each journaled batch in turn (one slot per batch).
 */
async function recoverJournaledBatches(): Promise<void> {
  if (!ports || useEpochOverridesStore.getState().busy) return
  for (const journaled of await journaledBatches()) {
    if (!ports || useEpochOverridesStore.getState().busy) return
    await recoverJournaledBatch(ports, journaled)
  }
}

async function recoverJournaledBatch(p: EpochOverridePorts, journaled: JournaledBatch): Promise<void> {
  if (resolvingInFlight.has(journaled.batchId)) return
  if (undoneBeforeResolve.has(journaled.batchId)) { await journalDrop(journaled.batchId); return }
  if (batches.has(journaled.batchId)) {
    const ids = (journaled.carriers ?? []).map((c) => c.documentId)
    if (ids.length === 0) return
    resolvingInFlight.add(journaled.batchId)
    try {
      if (!(await p.whenDurable(ids, RECOVERY_WAIT_MS)) || undoneBeforeResolve.has(journaled.batchId)) return
      await resolveJournaled(journaled)
    } finally {
      resolvingInFlight.delete(journaled.batchId)
    }
    return
  }
  const carriers = p.changesWithMessage((message) => isReapplyMessage(message, journaled.batchId))
  if (carriers.length === 0) {
    const held = journaled.carriers?.length ? await p.serverHolds(journaled.carriers).catch(() => false) : false
    if (held === true || held === 'retired') {
      await resolveJournaled(journaled)
      return
    }
    await journalDrop(journaled.batchId)
    return
  }
  if (!p.carriersDurable(carriers.map((c) => c.documentId))) {
    await journalCountAttempt(journaled)
    return
  }
  await resolveJournaled(journaled)
}

/**
 * Fetch this tab's pending rows. A refresh already in flight is NOT the
 * answer to a request made after a resolve: `force` waits
 * for it and runs again.
 */
export async function refreshOverrides(options: { force?: boolean } = {}): Promise<void> {
  if (!ports) return
  if (refreshing) {
    if (!options.force) return refreshing
    // Started before the caller's resolve: wait it out, then one that starts
    // after (or join one already started after).
    await refreshing.catch(() => undefined)
    if (refreshing) return refreshing
  }
  const controller = new AbortController()
  fetchController = controller
  const token = {}
  refreshingToken = token
  const mine: Promise<void> = (async () => {
    try {
      await recoverJournaledBatches()
      if (controller.signal.aborted || !ports) return
      const actors = ports.serverRows?.() === false ? [] : await ports.actorIds()
      if (controller.signal.aborted || !ports) return
      // the server's rows failing (offline, a 5xx) must not keep this
      // browser's own rows out of the review: they are loaded all the same,
      // the server's last known rows kept, and the failure said.
      let serverRows: OverrideRow[] = serverRowsHeld
      let serverError: unknown = null
      try {
        serverRows = await fetchOverrides(actors, controller.signal)
      } catch (error) {
        if (controller.signal.aborted) return
        // Without epochs only the values kept from a duplicate are asked
        // for. They stay on the server: the review of this browser's rows goes on.
        if (ports.serverRows?.() === false) console.warn('the values to review could not be read', error)
        else serverError = error
      }
      if (controller.signal.aborted || !ports) return
      // this browser's repoint rows, read again (another tab may have
      // recorded or decided some).
      const publishedBefore = repointPublishes
      const repointRows = await loadRepointOverrides(workspaceKvStore())
      if (controller.signal.aborted || !ports) return
      await fetchMissingEntities([...serverRows, ...repointRows])
      if (controller.signal.aborted || !ports) return
      serverRowsHeld = serverRows
      // A publish since the read holds the newer list: it stays.
      if (repointPublishes === publishedBefore) repointRowsHeld = repointRows
      applyRows(mergedRows())
      useEpochOverridesStore.setState({ error: serverError === null ? null : serverError instanceof Error ? serverError.message : String(serverError) })
    } catch (error) {
      if (!controller.signal.aborted) useEpochOverridesStore.setState({ error: error instanceof Error ? error.message : String(error) })
    } finally {
      if (fetchController === controller) fetchController = null
      // Only ITS OWN slot: a refresh of a workspace left, ending
      // late, must not clear the new workspace's refresh.
      if (refreshingToken === token) { refreshing = null; refreshingToken = null }
    }
  })()
  refreshing = mine
  await mine
}

export function setRowChecked(rowId: string, on: boolean): void {
  const s = useEpochOverridesStore.getState()
  const checked = toggleChecked(s.checked, rowId, on, s.statuses)
  const touched = new Set(s.touched)
  for (const id of new Set([...checked, ...s.checked])) if (checked.has(id) !== s.checked.has(id)) touched.add(id)
  touched.add(rowId)
  const pulled = new Set(s.pulled)
  if (on) pulled.delete(rowId)
  useEpochOverridesStore.setState({ checked, touched, pulled })
}

/** "All" checks only what can be applied as it stands: a row
 * changed since, an orphaned connection or an unsupported field stays
 * unchecked — the user checks it on purpose. */
export function setAllChecked(on: boolean): void {
  const s = useEpochOverridesStore.getState()
  const selectable = s.rows.filter((r) => {
    const kind = s.statuses.get(r.id)?.kind ?? 'ready'
    return kind === 'ready' || kind === 'needs' || kind === 'elsewhere'
  })
  useEpochOverridesStore.setState({
    checked: on ? new Set(selectable.map((r) => r.id)) : new Set(),
    touched: new Set(s.rows.map((r) => r.id)),
    pulled: on ? new Set() : s.pulled,
  })
}

export function openReview(): void {
  recomputeStatuses()
  useEpochOverridesStore.setState({ panelOpen: true, noticeCollapsed: true, compact: false })
}

export function closeReview(): void {
  useEpochOverridesStore.setState({ panelOpen: false, highlight: false, compact: false })
}

/** Back from the compact strip to the full review. */
export function expandReview(): void {
  recomputeStatuses()
  useEpochOverridesStore.setState({ compact: false })
}

/**
 * "Show in diagram": the LIVE model — the current epoch, which
 * already holds the other user's changes — on the diagram that contains the
 * entity, with it selected, and the highlight layer on. The panel folds into
 * a compact strip so the diagram stays visible; its
 * checkboxes stay as they are.
 */
export function showInDiagram(group: EntityGroup): boolean {
  useEpochOverridesStore.setState({ highlight: true, compact: true, refusal: null })
  if (!group.entityId || !group.collection) return false
  if (!UNDOABLE_OVERRIDE_COLLECTIONS.has(group.collection)) return showElsewhere(group.collection, group.entityId, group.rows.find((r) => r.diagramId)?.diagramId)
  const index = getDiagramIndex()
  const kind = group.collection === 'objects' ? 'object' : group.collection === 'connections' ? 'connection' : 'group'
  const owners = kind === 'object' ? index.objectToDiagramIds : kind === 'connection' ? index.connectionToDiagramIds : index.groupToDiagramIds
  const diagrams = owners.get(group.entityId)
  const current = useModelStore.getState().currentDiagramId
  // A member row is about ONE diagram, which may not list it.
  const about = group.rows.map(memberOf).find((member) => member !== null)?.diagramId
  const diagramId = about ?? (diagrams?.has(current ?? '') ? current : diagrams ? [...diagrams][0] : current)
  if (!diagramId) { useUIStore.getState().setCurrentView('diagram'); return false }
  openEntityInDiagram(diagramId, kind, group.entityId)
  return true
}

/** a comment or a flow is shown on its diagram, a diagram is opened,
 * an ADR on its page; a domain has no page of its own (false: nothing moved).
 * A comment or flow of a diagram that is not open is found by its row. */
function showElsewhere(collection: OverrideCollection, id: string, rowDiagramId?: string): boolean {
  const model = useModelStore.getState()
  const ui = useUIStore.getState()
  if (collection === 'decisionRecords') { ui.setCurrentView('decision-records'); return true }
  const inWindow = collection === 'comments' ? model.comments.find((c) => c.id === id)?.diagramId
    : collection === 'flows' ? model.flows.find((f) => f.id === id)?.diagramId : undefined
  // Off the window (another diagram's comment or flow): the row knows where.
  const diagramId = collection === 'diagrams' ? id
    : collection === 'comments' || collection === 'flows' ? inWindow ?? rowDiagramId : undefined
  if (!diagramId || !model.diagrams.some((d) => d.id === diagramId)) return false
  if (model.currentDiagramId !== diagramId) model.setCurrentDiagram(diagramId)
  ui.setCurrentView('diagram')
  return true
}

/** Open the diagram the first targeted entity is on (the refusal's way out). */
export function openDiagramForReapply(): void {
  const s = useEpochOverridesStore.getState()
  const row = s.rows.find((r) => overrideTarget(r))
  const t = row ? overrideTarget(row) : null
  if (t) {
    showInDiagram({ key: `${t.collection}:${t.entityId}`, collection: t.collection, entityId: t.entityId, rows: [row!] })
  } else {
    useUIStore.getState().setCurrentView('diagram')
  }
  useEpochOverridesStore.setState({ refusal: null, compact: false })
}

/** whether the batch writes anything the canvas undo history records
 * (objects, connections, groups). A batch of comments, flows, diagrams,
 * domains or ADRs alone needs neither the canvas nor an undo entry. */
function needsUndo(plan: ReturnType<typeof planReapply>): boolean {
  return plan.updates.some((u) => UNDOABLE_OVERRIDE_COLLECTIONS.has(u.collection))
    || plan.recreate.some((r) => UNDOABLE_OVERRIDE_COLLECTIONS.has(r.collection))
    || plan.deletes.length > 0
}

function applyBatchEdit(plan: ReturnType<typeof planReapply>): void {
  const store = useModelStore.getState()
  // Boot-from-server: an entity outside the window is put in it first, so
  // the store edit has something to change.
  for (const update of plan.updates) {
    const fetched = fetchedEntities[update.collection].get(update.id)
    if (fetched && ports?.seedForEdit) ports.seedForEdit(update.collection, fetched)
  }
  // ONE task: every record joins one undo entry (`undoHistory`'s rule).
  const of = (c: OverrideCollection) => plan.recreate.filter((r) => r.collection === c).map((r) => r.entity)
  const objects = of('objects') as unknown as C4Object[]
  const connections = of('connections') as unknown as Connection[]
  const groups = of('groups') as unknown as Group[]
  if (objects.length + connections.length + groups.length > 0) {
    useModelStore.getState().restoreDeletedEntities({ objects, connections, groups })
  }
  // A held object delete, re-applied. What the window lacks — X
  // or any connection to it — is put in it first (`seedForEdit`, as an edit
  // off the window is), so the store's own delete takes X and every
  // connection to it in this ONE recorded edit: one undo brings all back, and
  // none is left hanging.
  for (const held of plan.deletes) {
    const fetchedX = fetchedEntities.objects.get(held.id)
    if (fetchedX && ports?.seedForEdit) ports.seedForEdit('objects', fetchedX)
    const fetchedAlone = held.alone ? fetchedEntities.connections.get(held.id) : undefined
    if (fetchedAlone && ports?.seedForEdit) ports.seedForEdit('connections', fetchedAlone)
    for (const connection of heldIncident.get(held.id) ?? []) {
      if (held.connectionIds.includes(String(connection.id)) && ports?.seedForEdit) ports.seedForEdit('connections', connection)
    }
    const now = useModelStore.getState()
    for (const connectionId of held.connectionIds) {
      if (now.connections.some((c) => c.id === connectionId)) useModelStore.getState().deleteConnection(connectionId)
    }
    if (useModelStore.getState().objects.some((o) => o.id === held.id)) useModelStore.getState().deleteObject(held.id)
  }
  for (const update of plan.updates) {
    switch (update.collection) {
      case 'objects': store.updateObject(update.id, update.patch as Partial<C4Object>); break
      case 'connections': store.updateConnection(update.id, update.patch as Partial<Connection>, { shared: true }); break
      case 'groups': store.updateGroup(update.id, update.patch as Partial<Group>); break
      case 'comments': store.updateComment(update.id, update.patch as Partial<Comment>); break
      case 'flows': store.updateFlow(update.id, update.patch as Partial<Flow>); break
      case 'diagrams': store.updateDiagram(update.id, update.patch as Partial<Diagram>); break
      case 'domains': store.updateDomain(update.id, update.patch as Partial<Domain>); break
      case 'decisionRecords': store.updateDecisionRecord(update.id, update.patch as Partial<DecisionRecord>); break
    }
  }
}

/** Rows another tab re-applied are refreshed out of this review this long
 * after. */
export const ELSEWHERE_REFRESH_MS = 5_000
let elsewhereRefreshTimer: ReturnType<typeof setTimeout> | null = null

function scheduleElsewhereRefresh(): void {
  if (elsewhereRefreshTimer) clearTimeout(elsewhereRefreshTimer)
  elsewhereRefreshTimer = setTimeout(() => {
    elsewhereRefreshTimer = null
    void refreshOverrides({ force: true })
  }, ELSEWHERE_REFRESH_MS)
}

function refuse(refusal: ReapplyRefusal): null {
  useEpochOverridesStore.setState({ refusal })
  return null
}

/**
 * RE-APPLY: plan at the click against the replica, pull out
 * what changed since, write the rest as ONE undoable edit by this tab's actor
 * on the current epoch — every change tagged `{reapplyBatch}` — then resolve
 * the rows by that batch id once the batch's own carriers are durable. The
 * batch is journaled first, so a crash before the resolve is recovered by its
 * message.
 *
 * Refused: outside the diagram view, where an edit is not
 * recorded and could not be undone as one step; and while an epoch hop runs.
 */
export async function reapplyChecked(): Promise<{ batchId: string; reapplied: string[]; pulled: string[] } | null> {
  if (!ports) return null
  let s = useEpochOverridesStore.getState()
  if (s.busy) return null
  if (!ports.writable()) return refuse('hop')
  const batchId = crypto.randomUUID()
  // What the review named for each held delete, then the connections
  // to its object as they are now (read BEFORE the plan: nothing may await
  // between the plan and the edit).
  const shown = new Map(s.rows.filter(takesConnections).map((r) => [r.id,
    heldShown.get(r.id) ?? new Set((heldDeleteOf(r) ?? memberOf(r))!.connections.map((c) => c.id))]))
  const readFirst = (r: OverrideRow) => shown.has(r.id) || memberOf(r) !== null || placesOf(r) !== null
  if (s.rows.some(readFirst)) {
    // Every held row, checked or not: one checked during this await is then
    // compared with a list read at the click too.
    await readHeldIncident(s.rows.filter(readFirst))
    // The review as it is after the read: a click that
    // overlapped another re-apply plans from its result, not from before it.
    s = useEpochOverridesStore.getState()
    if (!ports || s.busy) return null
    if (!ports.writable()) return refuse('hop')
  }
  // A held delete pulled by the check stays
  // CHECKED — unchecked, the next « Re-apply » would discard it. It waits,
  // named with the list as it is, for the author's next click. Only the rows
  // the CHECK pulled: one pulled for another reason (X gone
  // since) is unchecked like any other row.
  const casPulled = new Set<string>()
  const checkHeld = (base: ReturnType<typeof planReapply>) => {
    const checkedPlan = checkMembers(checkHeldDeletes(base, s.rows, shown), s.rows, shown)
    for (const id of checkedPlan.pulled) if (!base.pulled.includes(id)) casPulled.add(id)
    return checkedPlan
  }
  const keepChecked = (id: string) => casPulled.has(id)
  let plan = checkHeld(planReapply(s.rows, s.checked, replica(), batchId))
  if (needsUndo(plan) && !undoHistory.recordable) return refuse('needsDiagram')
  // a comment or flow of another diagram is left pending AND checked:
  // unchecked, the next re-apply (on its diagram, where it is ready) would
  // discard it.
  const statusesNow = rowStatuses(s.rows, replica())
  const heldBack = plan.pulled.filter((id) => statusesNow.get(id)?.kind !== 'elsewhere' && !keepChecked(id))
  const pulled = new Set([...s.pulled, ...plan.pulled.filter(keepChecked), ...heldBack])
  const checked = new Set([...s.checked].filter((id) => !heldBack.includes(id)))
  useEpochOverridesStore.setState({ pulled, checked, touched: new Set([...s.touched, ...heldBack]), statuses: statusesNow, refusal: null })
  if (plan.reapplied.length === 0 && plan.dismissed.length === 0) return { batchId, reapplied: [], pulled: plan.pulled }
  useEpochOverridesStore.setState({ busy: true, error: null })
  // Members and places have journals of their own, and may wait for a document:
  // the batch names their rows once they are there, never before. A tab closed
  // meanwhile would find the rest of it durable, and resolve them with it.
  const namedAtOnce = (p: typeof plan) => {
    const later = new Set([...p.members, ...p.places].map(({ rowId }) => rowId))
    return p.reapplied.filter((id) => !later.has(id))
  }
  const journaled: JournaledBatch = { batchId, reapplied: namedAtOnce(plan), dismissed: plan.dismissed }
  batches.set(batchId, journaled)
  resolvingInFlight.add(batchId)
  /** Rows whose places or members did not reach this disk. */
  let unkept = new Set<string>()
  try {
    await journalWrite(journaled)
    if (plan.reapplied.length > 0) {
      ports.flushPending()
      // Planned BEFORE the journal's await — another tab of the same user
      // may have re-applied these very rows meanwhile
      // (its values reach this store through the sync). Planned again NOW,
      // synchronously before the edit: a row already re-applied there is
      // changed since here (its value is no longer the one the server kept)
      // and leaves this batch — that tab writes and resolves it, this one
      // neither writes it twice nor raises an alert. Idempotent across tabs.
      const fresh = checkHeld(planReapply(s.rows, checked, replica(), batchId))
      const elsewhere = plan.reapplied.filter((id) => !fresh.reapplied.includes(id))
      if (elsewhere.length > 0) {
        const now = useEpochOverridesStore.getState()
        useEpochOverridesStore.setState({
          pulled: new Set([...now.pulled, ...elsewhere]),
          checked: new Set([...now.checked].filter((id) => !elsewhere.includes(id) || keepChecked(id))),
          touched: new Set([...now.touched, ...elsewhere]),
          statuses: rowStatuses(s.rows, replica()),
        })
        plan = { ...fresh, dismissed: plan.dismissed, pulled: [...plan.pulled, ...elsewhere] }
        journaled.reapplied = namedAtOnce(plan)
        // The slot names only this batch's rows from now on — a recovery
        // after a crash before
        // the next write never resolves the other tab's rows in this batch's
        // name. Not awaited: nothing may await between the plan and the edit.
        void journalWrite(journaled).catch(() => undefined)
        // The other tab resolves them; their lines leave this review at a
        // refresh, which nothing else schedules (no timer, no hop).
        scheduleElsewhereRefresh()
      }
    }
    if (plan.reapplied.length === 0 && plan.dismissed.length === 0) {
      await journalDrop(batchId)
      return { batchId, reapplied: [], pulled: plan.pulled }
    }
    if (plan.reapplied.length > 0) {
      // `recordable` checked AGAIN, synchronously before the edit — the
      // view may have left the
      // diagram during the journal's await. `undoHistory.wrap` applies an
      // action even with no scope (it is only not recorded), so the edit
      // would be written and the refusal would say "nothing was changed".
      // Refused BEFORE anything is written.
      const undoable = needsUndo(plan)
      if (undoable && !undoHistory.recordable) {
        await journalDrop(batchId)
        return refuse('needsDiagram')
      }
      // Sealed first, and the top of the stack compared after:
      // the tag goes on THIS edit's entry or on nothing.
      undoHistory.seal()
      const before = undoHistory.top()
      // Before the edit, so that this browser's disk has them first.
      const membersKept = plan.members.length > 0 ? ports.applyMembers?.(plan.members).catch(() => false) ?? Promise.resolve(false) : Promise.resolve(true)
      applyBatchEdit(plan)
      const after = undoHistory.top()
      if (undoable && (after === null || after === before)) {
        // Nothing to undo was recorded: nothing is resolved, the journal
        // goes, and the user is told in words, not with the
        // internal reason.
        await journalDrop(batchId)
        return refuse('notRecorded')
      }
      if (undoable) undoHistory.tagLastEntry(`reapply:${batchId}`)
      // moves like the user's own, a step of their own in the undo
      // history. After the last refusal: that one says nothing was changed.
      if (plan.places.length > 0) undoHistory.seal()
      const placesKept = plan.places.length > 0 ? ports.applyPlaces?.(plan.places).catch(() => []) ?? Promise.resolve([]) : Promise.resolve([])
      // Members and places have journals of their own: nothing of them is in
      // the tagged flush.
      const edited = plan.members.length + plan.places.length < plan.reapplied.length
      const carriers = edited ? ports.flushTagged(reapplyMessage(batchId)) : []
      // Not on this disk: their rows stay.
      const placed = new Set<string>(await placesKept)
      unkept = new Set([...(await membersKept ? [] : plan.members), ...plan.places.filter(({ rowId }) => !placed.has(rowId))].map(({ rowId }) => rowId))
      journaled.reapplied = plan.reapplied.filter((id) => !unkept.has(id))
      // What carries it, with its heads: a recovery that no
      // longer finds the message asks the server for these heads.
      journaled.carriers = ports.carrierHeads(carriers)
      if (!undoneBeforeResolve.has(batchId)) await journalWrite(journaled).catch(() => undefined)
      // A flush that wrote NOTHING did not write the batch (an edit left in
      // the local journal, say): never "durable".
      const durable = !edited || (carriers.length > 0 && await ports.whenDurable(carriers, DURABLE_TIMEOUT_MS))
      // Undone while it became durable: nothing to resolve; its
      // rows stay pending, as an undone batch's do.
      if (undoneBeforeResolve.has(batchId)) return { batchId, reapplied: [], pulled: plan.pulled }
      // NOT durable in time: the journal STAYS, nothing is
      // resolved — the next review recovers it.
      if (!durable) throw new Error(`the re-applied edit is not durable yet; it is journaled and will be resolved later${unkept.size > 0 ? `; ${UNKEPT}` : ''}`)
    }
    const reapplied = plan.reapplied.filter((id) => !unkept.has(id))
    if (reapplied.length + plan.dismissed.length > 0) await resolveRows({ batchId, reapplied, dismissed: plan.dismissed })
    await journalDrop(batchId)
    if (reapplied.length > 0 || unkept.size === 0) useEpochOverridesStore.setState({ lastBatch: journaled })
    resolvingInFlight.delete(batchId)
    await refreshOverrides({ force: true })
    if (unkept.size > 0) throw new Error(UNKEPT)
    return { batchId, reapplied, pulled: plan.pulled }
  } catch (error) {
    useEpochOverridesStore.setState({ error: error instanceof Error ? error.message : String(error) })
    return null
  } finally {
    resolvingInFlight.delete(batchId)
    useEpochOverridesStore.setState({ busy: false })
  }
}

const UNKEPT = 'some shapes could not be put back now; their rows stay in the review'

/** Discard every row: one batch, nothing written. */
export async function dismissAll(): Promise<void> {
  const s = useEpochOverridesStore.getState()
  if (s.rows.length === 0 || s.busy) return
  const batchId = crypto.randomUUID()
  const dismissed = s.rows.map((r) => r.id)
  batches.set(batchId, { batchId, reapplied: [], dismissed })
  useEpochOverridesStore.setState({ busy: true })
  try {
    await resolveRows({ batchId, reapplied: [], dismissed })
    useEpochOverridesStore.setState({ lastDiscard: batchId })
    await refreshOverrides({ force: true })
  } catch (error) {
    useEpochOverridesStore.setState({ error: error instanceof Error ? error.message : String(error) })
  } finally {
    useEpochOverridesStore.setState({ busy: false })
  }
}

/** Undo "Discard my edits": the rows return to pending. */
export async function undoDiscard(): Promise<void> {
  const batchId = useEpochOverridesStore.getState().lastDiscard
  if (!batchId) return
  useEpochOverridesStore.setState({ lastDiscard: null })
  try {
    await resolveRows({ revert: batchId })
    await refreshOverrides({ force: true })
  } catch (error) {
    useEpochOverridesStore.setState({ error: error instanceof Error ? error.message : String(error) })
  }
}

/** UNDO of a batch: its rows return to `pending`, the notice shows them
 * again — or, undone before its resolve, it is never resolved. REDO
 * re-applies them under a NEW batch id, journaled, and
 * resolves only once its carriers are durable. */
function onTaggedStep(tag: string, direction: 'undo' | 'redo'): string | void {
  if (!tag.startsWith('reapply:')) return
  const batchId = tag.slice('reapply:'.length)
  const batch = batches.get(batchId)
  if (direction === 'undo') {
    // The undo that cancels a redo refused during a hop: that batch was
    // already undone and reverted; nothing more to do.
    if (cancellingRedo.delete(batchId)) return
    undoneBeforeResolve.add(batchId)
    // Its journal goes too: a reload must not resolve, as
    // re-applied, a batch the user undid before its resolve.
    void journalDrop(batchId)
      .then(() => resolveRows({ revert: batchId }))
      .then(() => refreshOverrides({ force: true }))
      .catch((error) => useEpochOverridesStore.setState({ error: error instanceof Error ? error.message : String(error) }))
    return
  }
  if (!batch || !ports) return
  // A redo during a hop: its write could land on the epoch
  // being left, untagged. It is REFUSED for real:
  // the history has already redone the store edit, so it is undone again
  // right after this step — the entry goes back on the redo stack, the store
  // is as before the redo, and "try again in a moment" is what happened.
  if (!ports.writable()) {
    useEpochOverridesStore.setState({ refusal: 'hop' })
    const redone = undoHistory.top()
    cancellingRedo.add(batchId)
    queueMicrotask(() => {
      if (redone === null || undoHistory.top() !== redone || !undoHistory.undo()) cancellingRedo.delete(batchId)
    })
    return
  }
  const next = crypto.randomUUID()
  const redone: JournaledBatch = { batchId: next, reapplied: batch.reapplied, dismissed: batch.dismissed }
  batches.set(next, redone)
  resolvingInFlight.add(next)
  const p = ports
  // Journaled BEFORE the tagged flush: issued first, so the
  // KV writes land in that order.
  const journaling = journalWrite(redone).catch(() => undefined)
  const carriers = p.flushTagged(reapplyMessage(next))
  redone.carriers = p.carrierHeads(carriers)
  void journaling
    .then(() => (undoneBeforeResolve.has(next) ? undefined : journalWrite(redone).catch(() => undefined)))
    .then(() => carriers.length > 0 && p.whenDurable(carriers, DURABLE_TIMEOUT_MS))
    .then(async (durable) => {
      if (!durable || undoneBeforeResolve.has(next)) return
      await resolveRows({ batchId: next, reapplied: redone.reapplied, dismissed: redone.dismissed })
      await journalDrop(next)
      await refreshOverrides({ force: true })
    })
    .catch((error) => useEpochOverridesStore.setState({ error: error instanceof Error ? error.message : String(error) }))
    .finally(() => resolvingInFlight.delete(next))
  return `reapply:${next}`
}

/** Entity label for a group: the entity's current name, else its id. */
export function entityLabel(group: EntityGroup): string {
  const missing = group.rows.map((row) => missingDiagramOf(row)).find((m) => m !== null)
  if (missing) return missing.entityName || (group.entityId ?? group.key)
  if (!group.collection || !group.entityId) return group.key
  const entity = replica().entity(group.collection, group.entityId) as { name?: string; label?: string; title?: string; text?: string } | undefined
  if (entity?.name) return entity.name
  if (entity?.label) return entity.label
  // an ADR by its title, a comment by the start of its text.
  if (entity?.title) return entity.title
  if (entity?.text) return entity.text.length > 60 ? `${entity.text.slice(0, 59)}…` : entity.text
  const member = group.rows.map(memberOf).find((m) => m?.entityName)
  if (member) return member.entityName
  const places = group.rows.map(placesOf).find((p) => p?.diagramName)
  if (places) return places.diagramName
  const late = group.rows.find((r) => overrideTarget(r)?.field.length === 0)?.lateValue as { name?: string } | undefined
  return late?.name ?? group.entityId
}

/** A name for an entity id (the "needs" note): object, then group. */
export function entityName(id: string): string {
  const view = replica()
  const entity = (view.entity('objects', id) ?? view.entity('groups', id)) as { name?: string } | undefined
  if (entity?.name) return entity.name
  const row = useEpochOverridesStore.getState().rows.find((r) => r.entityId === id && overrideTarget(r)?.field.length === 0)
  return (row?.lateValue as { name?: string } | undefined)?.name ?? id
}

export function installEpochOverrides(next: EpochOverridePorts): () => void {
  ports = next
  untag?.()
  untag = undoHistory.onTaggedStep(onTaggedStep)
  void refreshOverrides()
  return () => {
    if (ports === next) ports = null
    if (elsewhereRefreshTimer) clearTimeout(elsewhereRefreshTimer)
    elsewhereRefreshTimer = null
    fetchController?.abort()
    fetchController = null
    // The refresh in flight is the workspace being left's: a reinstall must
    // start its own, not be handed this one.
    refreshing = null
    refreshingToken = null
    untag?.()
    untag = null
    batches.clear()
    undoneBeforeResolve.clear()
    cancellingRedo.clear()
    resolvingInFlight.clear()
    fetchedEntities = noFetchedEntities()
    heldIncident = new Map()
    heldShown = new Map()
    memberLists = new Map()
    placesHeld = new Map()
    serverRowsHeld = []
    repointRowsHeld = []
    decidedBatches.clear()
    // EVERYTHING of the workspace being left.
    useEpochOverridesStore.setState({
      rows: [], statuses: new Map(), checked: new Set(), touched: new Set(), pulled: new Set(), panelOpen: false, highlight: false,
      noticeCollapsed: false, compact: false, busy: false, error: null, refusal: null, lastBatch: null, lastDiscard: null,
    })
  }
}
