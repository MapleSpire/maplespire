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

import type { C4Object, Connection, Group } from '../../types'
import { workspaceApiFetch } from '../api/http'
import {
  currentWorkspaceRef,
  subscribeWorkspaceRef,
  workspaceRefKey,
  type WorkspaceRef,
} from '../automerge/workspace'
import { appliedGeneration, copyLineage, isOlderBuildCopy, markGeneration } from './idbSchema'
import type {
  CachedConnectionInput, CachedDiagramManifestInput, CachedModelEntityInput, ModelCacheWorkspaceMeta,
} from './idbSchema'
import { dropReplacedCopies, publishPendingDocuments } from './modelReadCacheBootstrap'
import { storeCopiedDiagramDocs, type CopiedDiagramDoc } from '../offline/copiedDiagramDocs'
import { automaticReplacementStopped, replaceWorkspaceOfflineCopy } from '../offline/workspaceOfflineAvailability'
import { isServerReadModelEnabled } from './tierFlag'
import { getModelReadCacheWorker } from './workerClient'
import { subscribeCurrentWorkspaceInvalidations } from './workspaceInvalidation'
import { notifyModelIndexChanged, type ModelIndexChange } from './indexSync'

import { API_BASE } from '../api/base'
const FEED_LIMIT = 100
const ID_BATCH = 100
const UPSERT_BATCH = 500
const POLL_INTERVAL_MS = 30_000

type EntityChange = {
  generation: number
  kind: 'objects' | 'connections'
  upsertIds: string[]
  deleteIds: string[]
}
type ChangedIds = { upsertIds: string[]; deleteIds: string[] }
/** The precise lists a server publishes when one generation moved several
 *  kinds of rows (or diagram manifests). Carried on a reset/all so that a tab
 *  running an older build rebuilds, as it always did, instead of missing it. */
type ExactChanges = { objects?: ChangedIds; connections?: ChangedIds; diagrams?: ChangedIds }
type ResetChange = {
  generation: number
  kind: 'reset'
  scope: 'all' | 'groups' | 'diagrams' | 'connection_metrics'
  exact?: ExactChanges
}

/** A reset this reader must honour as one: every reset except an `exact` one. */
function isRealReset(event: ReadModelChange): boolean {
  return event.kind === 'reset' && !event.exact
}
type ReadModelChange = EntityChange | ResetChange

interface ChangeFeedPage {
  projectionGeneration: number
  events: ReadModelChange[]
  nextGeneration: number
  hasMore: boolean
  resetRequired: boolean
  /** Absent from an older server: the history mark at `nextGeneration`,
   * and whether the mark this browser sent is in the server's history (null =
   * it cannot tell). */
  mark?: string | null
  sameHistory?: boolean | null
}

interface ObjectByIdsPage {
  projectionGeneration: number
  items: Array<Omit<CachedModelEntityInput, 'payload'> & { payload: Record<string, unknown> }>
}

interface ConnectionByIdsPage {
  projectionGeneration: number
  items: Array<Omit<CachedConnectionInput, 'connection'> & { connection: Record<string, unknown> }>
  nextCursor?: string | null
}

type ChangeAction = 'upsert' | 'delete'

const inFlight = new Map<string, Promise<void>>()

function chunks<T>(items: T[], size: number): T[][] {
  const result: T[][] = []
  for (let offset = 0; offset < items.length; offset += size) result.push(items.slice(offset, offset + size))
  return result
}

function workspaceParams(workspace: WorkspaceRef): URLSearchParams {
  return new URLSearchParams({ landscapeId: workspace.landscapeId, versionId: workspace.versionId })
}

async function getJson<T>(path: string, params: URLSearchParams, signal?: AbortSignal): Promise<T> {
  const response = await workspaceApiFetch(`${API_BASE}${path}?${params.toString()}`, { signal })
  if (!response.ok) throw new Error(`${path} → HTTP ${response.status}`)
  return response.json() as Promise<T>
}

function idsOf(event: ReadModelChange, kind: keyof ExactChanges): ChangedIds | undefined {
  if (event.kind === 'reset') return event.exact?.[kind]
  return event.kind === kind ? event : undefined
}

function coalesce(events: ReadModelChange[], kind: keyof ExactChanges): Map<string, ChangeAction> {
  const actions = new Map<string, ChangeAction>()
  for (const event of events) {
    const ids = idsOf(event, kind)
    if (!ids) continue
    for (const id of ids.upsertIds ?? []) if (id) actions.set(id, 'upsert')
    for (const id of ids.deleteIds ?? []) if (id) actions.set(id, 'delete')
  }
  return actions
}

/** One page of the change feed answers it; past that, "unknown". */
const CHANGED_IDS_LIMIT = 500

/**
 * The entities the server's read model changed after `afterGeneration` — what
 * an SSE invalidation does not carry (it names a generation only). `null`
 * when it cannot be told from one page: a reset, a history gap, or more
 * changes than one page holds. A consumer holding a few entities (an inline
 * expansion) uses it to re-read only when one of THEIRS changed.
 */
export async function changedIdsSince(
  workspace: WorkspaceRef,
  afterGeneration: number,
  upToGeneration: number,
  signal?: AbortSignal,
): Promise<ModelIndexChange | null> {
  const params = workspaceParams(workspace)
  params.set('afterGeneration', String(afterGeneration))
  params.set('limit', String(CHANGED_IDS_LIMIT))
  const page = await getJson<ChangeFeedPage>('/api/model/cache/changes', params, signal)
  if (page.resetRequired || page.hasMore || page.events.some(isRealReset)) return null
  // Answered by a projection that has not reached the generation the
  // invalidation announced: an empty page would read "nothing changed" and
  // the change would be lost for good. Unknown instead.
  if (!(page.projectionGeneration >= upToGeneration)) return null
  return {
    objectIds: [...coalesce(page.events, 'objects').keys()],
    connectionIds: [...coalesce(page.events, 'connections').keys()],
  }
}

/** Asked AFTER a generation no projection reaches: the answer carries the
 *  current generation and no events. */
const BEYOND_ANY_GENERATION = Number.MAX_SAFE_INTEGER

/** The read model's current generation for a workspace — the baseline a
 *  consumer of `changedIdsSince` starts from. */
export async function currentServerGeneration(workspace: WorkspaceRef, signal?: AbortSignal): Promise<number> {
  return (await currentServerPoint(workspace, signal)).projectionGeneration
}

async function currentServerPoint(workspace: WorkspaceRef, signal?: AbortSignal, mark?: string | null): Promise<ChangeFeedPage> {
  const params = workspaceParams(workspace)
  params.set('afterGeneration', String(BEYOND_ANY_GENERATION))
  if (mark) params.set('mark', mark)
  params.set('limit', '1')
  const page = await getJson<ChangeFeedPage>('/api/model/cache/changes', params, signal)
  if (!Number.isSafeInteger(page.projectionGeneration)) throw new Error('read model answered no generation')
  return page
}

/** What the reads of an increment must reach, and how far they went: the rows
 * are read after the page, and the server may have moved on. */
interface ReadPoint { atLeast: number; upTo: number }

function requireGeneration(actual: number, point: ReadPoint): void {
  if (!Number.isFinite(actual) || actual < point.atLeast) {
    throw new Error(`read-model cache endpoint is behind the change feed (${actual} < ${point.atLeast})`)
  }
  point.upTo = Math.max(point.upTo, actual)
}

async function fetchChangedObjects(
  workspace: WorkspaceRef,
  ids: string[],
  point: ReadPoint,
  signal?: AbortSignal,
): Promise<CachedModelEntityInput[]> {
  const result: CachedModelEntityInput[] = []
  for (const batch of chunks(ids, ID_BATCH)) {
    const params = workspaceParams(workspace)
    params.set('ids', batch.join(','))
    const page = await getJson<ObjectByIdsPage>('/api/model/cache/objects/by-ids', params, signal)
    requireGeneration(page.projectionGeneration, point)
    result.push(...page.items.map((item) => ({
      ...item,
      payload: item.payload as unknown as C4Object | Group,
    })))
  }
  return result
}

async function fetchChangedConnections(
  workspace: WorkspaceRef,
  ids: string[],
  point: ReadPoint,
  signal?: AbortSignal,
): Promise<CachedConnectionInput[]> {
  const result: CachedConnectionInput[] = []
  for (const batch of chunks(ids, ID_BATCH)) {
    const params = workspaceParams(workspace)
    params.set('ids', batch.join(','))
    const page = await getJson<ConnectionByIdsPage>('/api/model/cache/connections/by-ids', params, signal)
    requireGeneration(page.projectionGeneration, point)
    result.push(...page.items.map((item) => ({
      ...item,
      connection: item.connection as unknown as Connection,
    })))
  }
  return result
}

interface DiagramByIdsPage {
  projectionGeneration: number
  items: Array<CachedDiagramManifestInput & CopiedDiagramDoc & { docDeferred?: true }>
}

async function fetchChangedDiagrams(
  workspace: WorkspaceRef,
  ids: string[],
  point: ReadPoint,
  signal?: AbortSignal,
): Promise<DiagramByIdsPage['items']> {
  const result: DiagramByIdsPage['items'] = []
  for (const batch of chunks(ids, ID_BATCH)) {
    const params = workspaceParams(workspace)
    params.set('ids', batch.join(','))
    // a diagram the copy gains comes with its DiagramDoc,
    // like the ones the download brought.
    params.set('include', 'docs')
    const page = await getJson<DiagramByIdsPage>('/api/model/cache/diagrams/by-ids', params, signal)
    requireGeneration(page.projectionGeneration, point)
    result.push(...page.items)
  }
  return result
}

/**
 * The DiagramDocs a feed page brought — and, one by one, those the server
 * DEFERRED past its byte budget (`docDeferred`: never a deletion).
 *
 * A failure to write them is LOUD (`console.error`) but does not stop the
 * page: the manifests and the entity rows still land, so the copy keeps
 * answering the list, and only that diagram stays not-editable offline
 *. A cancellation still stops everything.
 */
async function storeFeedDiagramDocs(items: ReadonlyArray<CopiedDiagramDoc>): Promise<void> {
  try {
    await storeCopiedDiagramDocs(items)
  } catch (error) {
    console.error('[model-read-cache] the DiagramDocs of a feed page were not stored; those diagrams are not editable offline', error)
  }
}

/** With the documents too large to travel in a page, asked for one by one. */
async function withDeferredDocs(
  workspace: WorkspaceRef,
  items: DiagramByIdsPage['items'],
  signal?: AbortSignal,
): Promise<DiagramByIdsPage['items']> {
  const result = [...items]
  try {
    for (const item of items) {
      if (!item.docDeferred) continue
      throwIfAborted(signal)
      const params = workspaceParams(workspace)
      params.set('ids', item.diagramId)
      params.set('include', 'docs')
      const alone = await getJson<DiagramByIdsPage>('/api/model/cache/diagrams/by-ids', params, signal)
      result.push(...alone.items.filter((one) => one.diagramId === item.diagramId))
    }
  } catch (error) {
    if (signal?.aborted || (error instanceof DOMException && error.name === 'AbortError')) throw error
    console.error('[model-read-cache] the DiagramDocs of a feed page were not read; those diagrams are not editable offline', error)
  }
  return result
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError')
}

/**
 * the STATIC plane (summary workspaces) announces a
 * registry change as `reset scope 'diagrams'` with no id list, which the
 * exact-id path cannot apply — and the copy then claimed "complete at G"
 * while missing every diagram created, renamed or deleted since. This
 * re-reads every manifest (references and list metadata, no documents),
 * upserts them, deletes those the server no longer serves, and fetches the
 * DiagramDocs of the diagrams the copy did not have.
 */
async function refreshAllDiagramManifests(
  workspace: WorkspaceRef,
  workspaceKey: string,
  point: ReadPoint,
  signal?: AbortSignal,
): Promise<{ upserted: CachedDiagramManifestInput[]; deleted: string[]; gained: DiagramByIdsPage['items'] }> {
  const worker = getModelReadCacheWorker()
  const before = new Set((await worker.listDiagramManifestIds({ workspaceKey }, signal)).ids)
  const upserted: CachedDiagramManifestInput[] = []
  let after: string | null = null
  for (let pageIndex = 0; pageIndex < 100_000; pageIndex += 1) {
    throwIfAborted(signal)
    const params = workspaceParams(workspace)
    params.set('limit', String(UPSERT_BATCH))
    if (after) params.set('after', after)
    const page: DiagramCachePageResponse = await getJson<DiagramCachePageResponse>('/api/model/cache/diagrams', params, signal)
    requireGeneration(page.projectionGeneration, point)
    upserted.push(...page.items)
    after = page.nextCursor
    if (!after) break
  }
  const seen = new Set(upserted.map((item) => item.diagramId))
  const gainedIds = upserted.filter((item) => !before.has(item.diagramId)).map((item) => item.diagramId)
  // Only the documents the copy lacks: a known diagram's document is already
  // in the local store (layout drift after the copy is a known limit).
  const gained = await fetchChangedDiagrams(workspace, gainedIds, point, signal)
  return { upserted, gained, deleted: [...before].filter((id) => !seen.has(id)) }
}

interface DiagramCachePageResponse {
  projectionGeneration: number
  items: CachedDiagramManifestInput[]
  nextCursor: string | null
}

async function fetchAdjacentConnections(
  workspace: WorkspaceRef,
  endpointIds: string[],
  point: ReadPoint,
  signal?: AbortSignal,
): Promise<CachedConnectionInput[]> {
  const byId = new Map<string, CachedConnectionInput>()
  for (const batch of chunks(endpointIds, ID_BATCH)) {
    let after: string | null = null
    for (let pageIndex = 0; pageIndex < 100_000; pageIndex += 1) {
      const params = workspaceParams(workspace)
      params.set('ids', batch.join(','))
      params.set('limit', String(UPSERT_BATCH))
      if (after) params.set('after', after)
      const page = await getJson<ConnectionByIdsPage>('/api/model/cache/connections/by-endpoints', params, signal)
      requireGeneration(page.projectionGeneration, point)
      for (const item of page.items) {
        const connection = item.connection as unknown as Connection
        byId.set(connection.id, { ...item, connection })
      }
      after = page.nextCursor ?? null
      if (!after) break
    }
  }
  return [...byId.values()]
}

async function upsertObjectBatches(
  workspaceKey: string,
  generation: number,
  items: CachedModelEntityInput[],
  signal?: AbortSignal,
): Promise<void> {
  const worker = getModelReadCacheWorker()
  for (const batch of chunks(items, UPSERT_BATCH)) {
    await worker.upsertObjects({ workspaceKey, generation, items: batch }, signal)
  }
}

async function upsertConnectionBatches(
  workspaceKey: string,
  generation: number,
  items: CachedConnectionInput[],
  signal?: AbortSignal,
): Promise<void> {
  const worker = getModelReadCacheWorker()
  for (const batch of chunks(items, UPSERT_BATCH)) {
    await worker.upsertConnections({ workspaceKey, generation, items: batch }, signal)
  }
}

/** One tab writes its rows at a time: two of them read at different moments, and
 * the older rows must not land over the newer ones. Only local writes are made
 * under it, so nobody waits for a network. */
async function withIncrementLock<T>(
  workspaceKey: string, signal: AbortSignal | undefined, write: () => Promise<T>,
): Promise<T> {
  if (typeof navigator === 'undefined' || !navigator.locks?.request) return write()
  return navigator.locks.request(`maplespire:offline-increment:${workspaceKey}`, { signal }, write)
}

async function applyChangePage(
  workspace: WorkspaceRef,
  meta: ModelCacheWorkspaceMeta,
  page: ChangeFeedPage,
  signal?: AbortSignal,
): Promise<ModelCacheWorkspaceMeta | null> {
  const workspaceKey = workspaceRefKey(workspace)
  const point: ReadPoint = { atLeast: page.nextGeneration, upTo: page.projectionGeneration }
  const objectActions = coalesce(page.events, 'objects')
  const connectionActions = coalesce(page.events, 'connections')
  const diagramActions = coalesce(page.events, 'diagrams')
  const objectUpsertIds = [...objectActions].filter(([, action]) => action === 'upsert').map(([id]) => id)
  const connectionUpsertIds = [...connectionActions].filter(([, action]) => action === 'upsert').map(([id]) => id)
  const diagramUpsertIds = [...diagramActions].filter(([, action]) => action === 'upsert').map(([id]) => id)

  // The static plane's registry announcement carries no ids: re-read every
  // manifest instead of the exact path (`refreshAllDiagramManifests`).
  const diagramsReset = page.events.some((event) => isRealReset(event) && event.kind === 'reset' && event.scope === 'diagrams')
  const [objects, changedConnections, adjacentConnections, exactDiagrams, refreshed] = await Promise.all([
    fetchChangedObjects(workspace, objectUpsertIds, point, signal),
    fetchChangedConnections(workspace, connectionUpsertIds, point, signal),
    fetchAdjacentConnections(workspace, [...objectActions.keys()], point, signal),
    diagramsReset ? Promise.resolve([]) : fetchChangedDiagrams(workspace, diagramUpsertIds, point, signal),
    diagramsReset
      ? refreshAllDiagramManifests(workspace, workspaceKey, point, signal)
      : Promise.resolve(null),
  ])
  const diagrams = refreshed
    ? refreshed.upserted
    : exactDiagrams.map(({ doc: _doc, docDeferred: _deferred, ...manifest }) => manifest)

  const returnedObjectIds = new Set(objects.map((item) => item.id))
  const returnedConnectionIds = new Set(changedConnections.map((item) => item.connection.id))
  const objectDeletes = new Set(
    [...objectActions].filter(([, action]) => action === 'delete').map(([id]) => id),
  )
  const connectionDeletes = new Set(
    [...connectionActions].filter(([, action]) => action === 'delete').map(([id]) => id),
  )
  // A requested upsert that is already absent was superseded by a newer server
  // deletion. Treat it as a tombstone; replaying the later event stays idempotent.
  for (const id of objectUpsertIds) if (!returnedObjectIds.has(id)) objectDeletes.add(id)
  for (const id of connectionUpsertIds) if (!returnedConnectionIds.has(id)) connectionDeletes.add(id)
  const returnedDiagramIds = new Set(diagrams.map((item) => item.diagramId))
  const diagramDeletes = new Set(
    [...diagramActions].filter(([, action]) => action === 'delete').map(([id]) => id),
  )
  if (!refreshed) for (const id of diagramUpsertIds) if (!returnedDiagramIds.has(id)) diagramDeletes.add(id)
  for (const id of refreshed?.deleted ?? []) diagramDeletes.add(id)

  const connectionById = new Map<string, CachedConnectionInput>()
  for (const item of adjacentConnections) connectionById.set(item.connection.id, item)
  for (const item of changedConnections) connectionById.set(item.connection.id, item)
  const documents = await withDeferredDocs(workspace, refreshed?.gained ?? exactDiagrams, signal)
  // The rows just read may be newer than the page. Say how far they go before the
  // first one is written: interrupted after it, the copy holds rows its committed
  // generation does not tell of, from a point a restored server may not have.
  const now = await currentServerPoint(workspace, signal, page.mark)
  // Restored while the rows were being read: nothing is written, the next poll
  // compares again.
  if (now.sameHistory === false || now.projectionGeneration < point.upTo) return null
  const mark = now.mark ?? page.mark
  const committed = await withIncrementLock(workspaceKey, signal, async () => {
    const { accepted } = await getModelReadCacheWorker().announceIncrement({
      workspaceKey, activeGeneration: meta.activeGeneration, from: appliedGeneration(meta), readMark: copyLineage(meta)?.mark, readUpTo: now.projectionGeneration, ...(mark ? { mark } : {}),
    }, signal)
    if (!accepted) return null
    await storeFeedDiagramDocs(documents)
    await upsertObjectBatches(workspaceKey, meta.activeGeneration, objects, signal)
    await upsertConnectionBatches(workspaceKey, meta.activeGeneration, [...connectionById.values()], signal)
    for (const batch of chunks(diagrams, UPSERT_BATCH)) {
      await getModelReadCacheWorker().upsertDiagramManifests(
        { workspaceKey, generation: meta.activeGeneration, items: batch }, signal)
    }
    await getModelReadCacheWorker().deleteEntities({
      workspaceKey,
      generation: meta.activeGeneration,
      objectIds: [...objectDeletes],
      connectionIds: [...connectionDeletes],
      diagramIds: [...diagramDeletes],
      // A render this cache built offline is a function of the rows and
      // manifests just changed, at the same generation: it must be rebuilt.
      dropRenders: objectActions.size + connectionActions.size + diagramActions.size > 0,
    }, signal)
    // Commit last. A crash before this line replays harmlessly; a committed
    // generation therefore always means every cache mutation is durable.
    return getModelReadCacheWorker().commitServerGeneration({
      workspaceKey,
      serverGeneration: page.nextGeneration,
      activeGeneration: meta.activeGeneration,
    }, signal)
  })
  if (!committed) return null
  notifyModelIndexChanged({ objectIds: [...objectActions.keys()], connectionIds: [...connectionActions.keys()] })
  return committed
}

/**
 * The copy belongs to another history than the server's — a restored
 * backup, a read model started again. Its numbers mean nothing there, so no
 * increment may be applied to it.
 *
 * `meta` was read BEFORE the request: on one history generations only grow, so
 * a server answering a lower one has gone back. Generation 0 is a server that
 * has projected nothing yet, and proves nothing.
 */
function copyIsOutdated(meta: ModelCacheWorkspaceMeta, page: ChangeFeedPage): boolean {
  const lineage = copyLineage(meta)
  return lineage?.outdatedSince !== undefined
    || page.sameHistory === false
    || (page.projectionGeneration > 0
      && page.projectionGeneration < Math.max(meta.serverGeneration, lineage?.readUpTo ?? 0))
}

/** How long after a failed replacement the feed tries it again by itself. */
const REPLACEMENT_RETRY_MS = 5 * 60_000

/** Replaces a copy that stays readable meanwhile. Each attempt may download it
 * whole, for nothing when there is no room for two copies or when the server
 * moves faster than the download: failures are spaced. One that the server can
 * still complete goes on from its last page, at once. */
async function replaceCopy(
  workspace: WorkspaceRef, meta: ModelCacheWorkspaceMeta, page: ChangeFeedPage, signal?: AbortSignal,
): Promise<void> {
  if (automaticReplacementStopped(meta.workspaceKey)) return
  const job = meta.offlineDownload
  const resumes = job?.status === 'interrupted' && job.serverGeneration === page.projectionGeneration
  // A date in the future is a clock set back since: it says nothing.
  const age = Date.now() - (job?.updatedAt ?? 0)
  if (job && job.status !== 'running' && !resumes && age >= 0 && age < REPLACEMENT_RETRY_MS) return
  await replaceWorkspaceOfflineCopy({ signal, workspace })
}

async function runPoll(workspace: WorkspaceRef, signal?: AbortSignal): Promise<void> {
  if (!isServerReadModelEnabled()) return
  const workspaceKey = workspaceRefKey(workspace)
  const statuses = await getModelReadCacheWorker().storageStatus({ workspaceKey }, signal)
  let meta = statuses[0]
  // Partial working sets are refreshed opportunistically by their bounded API
  // reads. The durable feed is only promised for an explicit complete copy.
  if (!meta || !meta.pinned || meta.coverage !== 'full') return
  // First: putting documents in place needs room, which these rows take.
  await dropReplacedCopies(workspaceKey)
  // Offline too: the copy is complete, only its documents are not in place.
  meta = await publishPendingDocuments(meta)
  // Another tab may have removed it meanwhile.
  if (!meta.pinned || meta.coverage !== 'full') return
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return

  for (let pageIndex = 0; pageIndex < 100_000; pageIndex += 1) {
    const olderBuild = isOlderBuildCopy(meta)
    const mark = copyLineage(meta)?.mark
    const from = appliedGeneration(meta)
    const params = workspaceParams(workspace)
    params.set('afterGeneration', String(from))
    params.set('limit', String(FEED_LIMIT))
    if (mark) params.set('mark', mark)
    const page = await getJson<ChangeFeedPage>('/api/model/cache/changes', params, signal)
    if (copyIsOutdated(meta, page)) {
      if (page.projectionGeneration <= 0) return
      const { marked } = await getModelReadCacheWorker().markCopyOutdated(
        { workspaceKey, activeGeneration: meta.activeGeneration }, signal)
      // Not marked: another tab has replaced it. The next poll reads the new one.
      if (marked) await replaceCopy(workspace, meta, page, signal)
      return
    }
    if (page.resetRequired || page.events.some((event) => isRealReset(event) && event.kind === 'reset' && event.scope === 'all')) {
      try {
        await replaceCopy(workspace, meta, page, signal)
      } finally {
        // Its changes cannot be followed one by one: not replaced, it is out of
        // date. Replaced, this names a copy that is not the active one any more.
        await getModelReadCacheWorker().markCopyOutdated({ workspaceKey, activeGeneration: meta.activeGeneration })
      }
      return
    }
    if (!page.events.length) {
      if (olderBuild) {
        // Replaced, not adopted, and not called out of date: that is not known.
        // Only once caught up: until its replacement succeeds, it is followed.
        if (page.projectionGeneration > 0) await replaceCopy(workspace, meta, page, signal)
      } else if (page.mark && page.nextGeneration === from
        && (!mark || (page.sameHistory === true && markGeneration(mark) < from))) {
        // A copy without the mark of the point it is at takes it: a server may
        // have given none for a while.
        await getModelReadCacheWorker().announceIncrement({
          workspaceKey, activeGeneration: meta.activeGeneration, from, readMark: mark, readUpTo: from, mark: page.mark,
        }, signal)
      }
      return
    }
    const active = meta.activeGeneration
    const applied = await applyChangePage(workspace, meta, page, signal)
    if (!applied || applied.activeGeneration !== active || !(page.hasMore || olderBuild)) return
    meta = applied
  }
  throw new Error('read-model change feed exceeded its safety page limit')
}

export function pollCurrentWorkspaceChangeFeed(signal?: AbortSignal): Promise<void> {
  const workspace = currentWorkspaceRef()
  const key = workspaceRefKey(workspace)
  const existing = inFlight.get(key)
  if (existing) return existing
  const task = runPoll(workspace, signal).finally(() => inFlight.delete(key))
  inFlight.set(key, task)
  return task
}

/**
 * Keep complete offline copies current without syncing the whole Automerge
 * workspace. SSE is only a low-latency invalidation signal: the existing
 * durable, idempotent change-feed consumer remains authoritative, while a slow
 * poll catches missed notifications and environments without EventSource.
 *
 * The tier check is DYNAMIC, inside `runPoll` and `refreshEvents`. `main.tsx`
 * calls this once at module evaluation — before any bridge exists, so before any
 * workspace root has been read. Testing `isServerReadModelEnabled()` here would
 * return a no-op disposer for the entire page life of a client with NO Vite
 * flags, which is precisely the client the summary contract is built for: it
 * enters the server tier later, from its root.
 *
 * A dynamic guard rather than a `refreshModelReadCacheChangeFeed()` the bridge
 * calls: the bridge would need a new import edge into the read cache AND a call
 * on every path that enters or leaves the contract (boot, the meta-less refusal,
 * stopBridge, a workspace switch) — four sites that can drift from the one
 * predicate. Here there is one predicate and no edge. The cost of installing
 * unconditionally is one 30 s interval plus a few listeners whose handlers
 * return on the first line while the tier is off.
 */
export function installModelReadCacheChangeFeed(): () => void {
  if (typeof window === 'undefined') return () => undefined
  let disposed = false
  let invalidationUnsubscribe: (() => void) | null = null
  let invalidationWorkspaceKey: string | null = null
  let eventGateRequest = 0
  const controller = new AbortController()
  const poll = () => {
    if (disposed || document.visibilityState === 'hidden') return
    void pollCurrentWorkspaceChangeFeed(controller.signal).catch((error) => {
      if (!controller.signal.aborted && import.meta.env.DEV) {
        console.warn('[model-read-cache] incremental refresh failed; cached copy remains usable', error)
      }
    })
  }
  const closeEvents = () => {
    invalidationUnsubscribe?.()
    invalidationUnsubscribe = null
    invalidationWorkspaceKey = null
  }
  const refreshEvents = () => {
    const gateRequest = ++eventGateRequest
    if (
      disposed
      || !isServerReadModelEnabled()
      || document.visibilityState === 'hidden'
      || navigator.onLine === false
    ) {
      closeEvents()
      return
    }
    const workspace = currentWorkspaceRef()
    const workspaceKey = workspaceRefKey(workspace)
    void getModelReadCacheWorker().storageStatus({ workspaceKey }, controller.signal).then((statuses) => {
      if (disposed || controller.signal.aborted || gateRequest !== eventGateRequest) return
      const shouldStream = statuses.some((meta) => meta.pinned && meta.coverage === 'full')
      if (!shouldStream) {
        if (invalidationWorkspaceKey === workspaceKey) closeEvents()
        return
      }
      if (invalidationUnsubscribe && invalidationWorkspaceKey === workspaceKey) return
      closeEvents()
      invalidationWorkspaceKey = workspaceKey
      invalidationUnsubscribe = subscribeCurrentWorkspaceInvalidations(poll)
    }).catch((error) => {
      if (!controller.signal.aborted && import.meta.env.DEV) {
        console.warn('[model-read-cache] unable to evaluate SSE eligibility', error)
      }
    })
  }
  const initialTimer = window.setTimeout(() => {
    refreshEvents()
    poll()
  }, 1_000)
  const interval = window.setInterval(() => {
    refreshEvents()
    poll()
  }, POLL_INTERVAL_MS)
  const onVisibility = () => {
    if (document.visibilityState === 'visible') {
      refreshEvents()
      poll()
    } else {
      eventGateRequest += 1
      closeEvents()
    }
  }
  const onOnline = () => {
    refreshEvents()
    poll()
  }
  const onOffline = () => {
    eventGateRequest += 1
    closeEvents()
  }
  const unsubscribeWorkspace = subscribeWorkspaceRef(() => {
    eventGateRequest += 1
    closeEvents()
    refreshEvents()
    poll()
  })
  window.addEventListener('online', onOnline)
  window.addEventListener('offline', onOffline)
  window.addEventListener('focus', poll)
  document.addEventListener('visibilitychange', onVisibility)
  return () => {
    disposed = true
    eventGateRequest += 1
    controller.abort()
    closeEvents()
    unsubscribeWorkspace()
    window.clearTimeout(initialTimer)
    window.clearInterval(interval)
    window.removeEventListener('online', onOnline)
    window.removeEventListener('offline', onOffline)
    window.removeEventListener('focus', poll)
    document.removeEventListener('visibilitychange', onVisibility)
  }
}

export function __resetModelReadCacheChangeFeedForTests(): void {
  inFlight.clear()
}
