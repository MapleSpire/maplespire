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

import { randomBytes, randomUUID } from 'node:crypto'
import {
  isValidAutomergeUrl,
  type Repo,
  type DocHandle,
  type DocumentId,
} from '@automerge/automerge-repo'
import { pool } from '../db.js'
import { ensureDefaultOrg } from '../auth/schema.js'
import { upsertVersionScope } from '../rbac/schema.js'
import { forkRoot, isSummaryOnlyRoot, SUMMARY_FORK_UNSUPPORTED_MESSAGE } from '../forkRoot.js'
import { createBootstrapDocument } from '../bootstrapMint.js'
import { installedOwnership, noteRefusedBeforeOpen, openBootstrapScope, type BootstrapScope } from '../bootstrapScope.js'
import { MERGE_TWO_OWNERS_CODE, MergeTwoOwnersError, requireMergeOwners, type MergeOwners } from '../syncCells/mergeOwners.js'
import { WriteAuthorityLostError, WriteAuthorityUnavailableError } from '../syncCells/writeAuthority.js'
import { changeNoted, changeStoredFirst, withWriteLedger, type BeforeChange } from '../durableWrites.js'
import { isRouteField, setRoute } from '../routeFields.js'
import {
  invalidateAllowedWorkspaceKeysCache,
  notifyWorkspaceCreated,
  notifyWorkspaceDocumentsCreated,
  type WorkspaceKey,
} from '../rbac/docScope.js'
import { claimWorkspaceDocuments } from '../rbac/documentClaims.js'
import { incompleteDocumentsOf, noteRefusedMaintenance } from '../readModel/incompleteDocumentGuards.js'
import { purgeServerCreationPlacement } from '../rbac/serverCreationPlacement.js'
import { coverWorkspace, noteCoveredLocally } from '../rbac/claimCoverage.js'
import { materializeFullModel, type FullModel, type HeadsMap } from './materialize.js'
import { diffModels, resolveConflicts, type DraftConflict, type DraftChange, type ChangeCollection, type Resolutions } from './merge.js'
import {
  isSparseDraftManifest,
  type DraftBaseManifest,
  type RootManifest, DEEP_DRAFT_WITHOUT_BASE_MESSAGE, isDeepStaticDraftManifest } from './manifest.js'
import { materializeSparseDraftModels } from './sparse.js'
import {
  awaitStaticProjection,
  DEEP_DRAFT_NOT_CAUGHT_UP_MESSAGE,
  DEEP_DRAFT_NOT_READY_MESSAGE,
  DEEP_DRAFT_SNAPSHOT_REFUSED_MESSAGE,
  ensureMergeSnapshot,
  materializeDeepDraftModels,
  withDraftMergeLock,
  type DeepDraftSides,
  type SummarySnapshotRequest,
} from './deepDraft.js'
import { VERSION_COPY_PREPARING_STATUS } from '../readModel/versionCopyRequest.js'
import { DRAFT_INLINE_COLLECTIONS, DRAFT_MODEL_COLLECTIONS } from '../modelCollections.js'
import {
  deleteOverlayEntities,
  overlaySegmentUrls,
  writeOverlayEntities,
  type OverlayMetaLike,
} from '../overlaySegments.js'
import type { AutomergeResidencyLeases } from '../automergeResidency.js'
import { findReadyDocument } from '../automergeRepoCompat.js'
import { syncStubObjectScopes } from '../ai/core/stubObjectScopes.js'
import { registerStaticReadModelDocuments } from '../readModel/staticWorkspace.js'

/**
 * Merge a draft into the live model.
 *
 * Re-derives the 3-way diff (base = parent@fork, ours = parent@now, theirs = draft@now)
 * — the SAME parent root the Changes UI diffed against, so the reviewed changeset is exactly
 * what we apply. If there are conflicts the merge is blocked (route → 409). Otherwise the
 * draft's non-conflicting changeset is applied onto the parent root IN PLACE (preserving any
 * current-only entities the draft never touched), a NEW named version snapshots the merged
 * state, and the draft is marked merged.
 *
 * Returns null when the draft / its base / its parent can't be resolved (route → 404).
 *
 * SAFETY: Automerge writes (CRDT-idempotent) happen first; the two DB ops (snapshot insert +
 * mark-merged) are wrapped in one transaction. A re-run converges — applied changes drop out
 * of the recomputed diff, diagram-create is dedupe-guarded, and an already-merged draft
 * short-circuits — so a crash between the Automerge writes and the DB commit is recoverable.
 */

const SHARD_SIZE = Number(process.env.AM_SHARD_SIZE ?? 200)

interface RootLike {
  modelUrl?: string
  modelMetaUrl?: string
  shardUrls?: string[]
  registrySummaryOnly?: boolean
}
interface MetaLike extends OverlayMetaLike {
  objectShardUrls?: string[]
  connectionShardUrls?: string[]
  editsObjectShardUrl?: string
  editsConnectionShardUrl?: string
  deletedObjectIds?: string[]
  deletedConnectionIds?: string[]
  decisionRecordShardUrls?: string[]
  deletedDecisionRecordIds?: string[]
  [k: string]: unknown
}
interface RegistryShardDoc { diagrams: Record<string, Record<string, unknown>> }
type ModelDocLike = Record<string, Record<string, unknown>>
interface DiagramDocLike {
  objectIds?: string[]
  connectionIds?: string[]
  groupIds?: string[]
  layouts?: Record<string, unknown>
  lowerRouting?: Record<string, unknown>
  flows?: Record<string, unknown>
  [k: string]: unknown
}

/** Draft collection -> model collection, and the inline ones (ModelMeta):
 * both from `modelCollections.ts`, compared against the entity-family registry. */
export const MODEL_KEY: Partial<Record<ChangeCollection, keyof FullModel>> = DRAFT_MODEL_COLLECTIONS
export const INLINE_COLLECTIONS: readonly ChangeCollection[] = DRAFT_INLINE_COLLECTIONS
/** DiagramDoc keys that are NOT scalar settings (handled separately) — used to
 * wholesale-replace settings so a field the draft REMOVED is actually cleared. */
const DIAGRAM_NON_SETTINGS = new Set(['objectIds', 'connectionIds', 'groupIds', 'layouts', 'lowerRouting', 'flows', 'comments', 'checkpoints', 'objectScopes'])

/**
 * Claim-at-write context, plus the scope that fences the creation: every document the changeset CREATES on the parent — diagram copies,
 * fresh registry shards, overlay segments — is minted through `scope` when one
 * is supplied, so it is noted under the PARENT's lease and fenced on every save
 * until the claim that follows commits. `applyMerge` always supplies it; the
 * DB-free unit suites may pass a claim without one and take the plain mint.
 */
export interface MergeClaimContext {
  workspace: WorkspaceKey
  rootUrl: string
  scope?: BootstrapScope
}

interface ApplyChangesetOptions {
  onDocumentTouched?: (handle: DocHandle<unknown>) => void
  /** Claim-at-write context: every document this changeset CREATES
   * (diagram copies, fresh registry shards, overlay segments) is claimed for
   * `workspace` BEFORE any parent link is published. Optional only for the
   * DB-free unit suites; applyMerge always passes it. */
  claim?: MergeClaimContext
  /** told of every overlay segment a SUMMARY parent's write
   * created, so the durable caller can allow-list and enqueue it. */
  onSummarySegments?: (segments: Array<{ documentId: string; kind: 'object-overlay' | 'connection-overlay' }>) => void
  /** The server-side DSL import: the DiagramDoc content of a CREATED
   * diagram, for a writer that has no draft document to clone. When it
   * answers, the copy is built from it instead of `theirs.diagrams[id].meta.docUrl`;
   * everything after (create, flush, claim, then the stub) is the same path.
   * The draft merge never passes it. */
  diagramContent?: (id: string) => Record<string, unknown> | undefined
}

export interface MergeDurabilityOptions {
  residency?: AutomergeResidencyLeases
  workspace?: string
  /** Claim-at-write context for every document the merge creates on the
   * parent root. applyMerge supplies it; test callers may omit it. */
  claim?: MergeClaimContext
  /** the deep-draft merge, deep drafts: the pre-merge snapshot request (default: the
   * parent's asynchronous copy through `landscapes.ts`). A test seam. */
  requestSnapshot?: SummarySnapshotRequest
  /** See `ApplyChangesetOptions.diagramContent`. */
  diagramContent?: (id: string) => Record<string, unknown> | undefined
  /** the deep-draft merge, deep drafts: the bound on the wait for both workspaces'
   * saved revisions to be projected (`awaitStaticProjection`). */
  projectionWaitMs?: number
  /** The bound on the wait for the snapshot's scope (default
   * `SNAPSHOT_SCOPE_DEADLINE_MS`). A test seam. */
  scopeRegistrationDeadlineMs?: number
  /** The wait for storage, `WRITE_CONFIRMATION_TIMEOUT_MS` by default;
   * null, no bound, for a job. */
  confirmTimeoutMs?: number | null
  /** Asked before each change of a document of the parent. */
  beforeChange?: BeforeChange
}

function plain<T>(v: T): T {
  return JSON.parse(JSON.stringify(v)) as T
}
async function find<T>(repo: Repo, url: string): Promise<DocHandle<T>> {
  return findReadyDocument<T>(repo, url)
}
async function readDoc<T>(repo: Repo, url: string): Promise<T | undefined> {
  return (await find<T>(repo, url)).doc()
}
function groupByDiagram(changes: DraftChange[]): Map<string, DraftChange[]> {
  const m = new Map<string, DraftChange[]>()
  for (const c of changes) {
    if (!c.diagramId) continue
    const arr = m.get(c.diagramId)
    if (arr) arr.push(c)
    else m.set(c.diagramId, [c])
  }
  return m
}

/** A document the merge creates on the PARENT root: through the caller's
 *  SCOPE when it has one (applyMerge always does — named for the parent's
 *  workspace, noted under the parent's lease, fenced on every save), named but
 *  unfenced for a claim context without a scope, a plain `repo.create` for the
 *  DB-free unit suites that omit the claim. The claim that follows each
 *  creation is what keeps the name honest — see `bootstrapMint.ts`. */
function createMergeDocument<T extends object>(
  repo: Repo,
  claim: MergeClaimContext | undefined,
  value: T,
): DocHandle<T> {
  if (claim?.scope) return claim.scope.create<T>(repo, value)
  return claim ? createBootstrapDocument<T>(repo, claim.workspace, value) : repo.create<T>(value)
}

async function findOrCreateRegistryShard(
  repo: Repo,
  rootHandle: DocHandle<RootLike>,
  claim?: MergeClaimContext,
): Promise<DocHandle<RegistryShardDoc>> {
  const shardUrls = rootHandle.doc()?.shardUrls ?? []
  for (const u of shardUrls) {
    if (!isValidAutomergeUrl(u)) continue
    const h = await find<RegistryShardDoc>(repo, u)
    if (Object.keys(h.doc()?.diagrams ?? {}).length < SHARD_SIZE) return h
  }
  const fresh = createMergeDocument<RegistryShardDoc>(repo, claim, { diagrams: {} })
  await fresh.whenReady()
  // A root must never publish a reference to a child that is not durable yet.
  await repo.flush([fresh.documentId])
  // ...and never a reference to a child that is not CLAIMED yet — a
  // throw here aborts the merge before the root link exists.
  if (claim) {
    await notifyWorkspaceDocumentsCreated({
      ...claim.workspace,
      rootUrl: claim.rootUrl,
      documentIds: [String(fresh.documentId)],
    })
  }
  // Stored before the root here has it: refused and kept in memory, the link
  // came back later beside the registry the other cell had made.
  await changeStoredFirst(repo, rootHandle, (r) => {
    if (!r.shardUrls) r.shardUrls = []
    r.shardUrls.push(fresh.url)
  })
  return fresh
}

async function findRegistryShardWithDiagram(
  repo: Repo,
  shardUrls: string[],
  id: string
): Promise<DocHandle<RegistryShardDoc> | null> {
  for (const u of shardUrls) {
    if (!isValidAutomergeUrl(u)) continue
    const h = await find<RegistryShardDoc>(repo, u)
    if (h.doc()?.diagrams?.[id]) return h
  }
  return null
}

/** Build a registry stub (denormalized) from the draft's diagram meta + a new docUrl.
 * `docScopes` is the COPIED DiagramDoc's `objectScopes`: the doc is the
 * authority, and the stub's copy feeds "external in N of M diagrams". */
function stubFrom(dmeta: Record<string, unknown>, docUrl: string, docScopes: unknown): Record<string, unknown> {
  const stub: Record<string, unknown> = {
    id: dmeta.id,
    name: dmeta.name,
    type: dmeta.type,
    docUrl,
    objectIds: dmeta.objectIds ?? [],
    connectionIds: dmeta.connectionIds ?? [],
    groupIds: dmeta.groupIds ?? [],
  }
  if (dmeta.parentObjectId !== undefined) stub.parentObjectId = dmeta.parentObjectId
  syncStubObjectScopes(stub, docScopes)
  return stub
}

/**
 * Apply a non-conflicting changeset onto `currentRootUrl` IN PLACE, pulling every value from
 * `theirs`. Pure Automerge (no DB) so it is unit-testable with an in-memory repo. Idempotent:
 * upserts are put-wins, deletes/tombstones are dedupe-safe, diagram-create is guarded.
 */
export async function applyChangeset(
  repo: Repo,
  currentRootUrl: string,
  theirs: FullModel,
  ours: FullModel,
  changes: DraftChange[],
  options: ApplyChangesetOptions = {},
): Promise<DocumentId[]> {
  const touchedDocumentIds = new Set<DocumentId>()
  const retain = <T extends DocHandle<unknown>>(handle: T): T => {
    options.onDocumentTouched?.(handle)
    return handle
  }
  const track = <T extends DocHandle<unknown>>(handle: T): T => {
    retain(handle)
    touchedDocumentIds.add(handle.documentId)
    return handle
  }
  const rootHandle = retain(await find<RootLike>(repo, currentRootUrl))
  const root = rootHandle.doc()
  if (!root) throw new Error(`applyChangeset: current root unavailable (${currentRootUrl})`)
  const sharded = !!root.modelMetaUrl && isValidAutomergeUrl(root.modelMetaUrl)
  // a SUMMARY parent's registry baseline is frozen and server-owned
  // (`rootShape.ts`): the merge writes its diagrams the way its clients do —
  // creations through a registry INBOX the server folds into the head
  // (`readModel/registryFold.ts`), deletions as `ModelMeta.deletedDiagramIds`
  // tombstones — never into a baseline registry shard.
  const summaryRegistry = sharded && root.registrySummaryOnly === true
  let summaryMeta: DocHandle<MetaLike> | undefined

  // --- Model collections ---
  if (!sharded && root.modelUrl && isValidAutomergeUrl(root.modelUrl)) {
    const modelHandle = track(await find<ModelDocLike>(repo, root.modelUrl))
    changeNoted(modelHandle, (m) => {
      for (const ch of changes) {
        const key = MODEL_KEY[ch.collection]
        if (!key) continue
        // Assign, then RE-READ: `m[key] ?? (m[key] = {})` yields the plain `{}`,
        // not the proxy the document now holds, and every write into it is lost.
        if (!m[key]) m[key] = {}
        const coll = m[key]
        if (ch.kind === 'deleted') delete coll[ch.id]
        else {
          const v = (theirs[key] as Record<string, unknown>)[ch.id]
          if (v !== undefined) coll[ch.id] = v as Record<string, unknown>
        }
      }
    })
  } else if (sharded) {
    const metaHandle = track(await find<MetaLike>(repo, root.modelMetaUrl!))
    summaryMeta = metaHandle
    // groups/domains/tags/decisionRecords are inline in ModelMeta.
    changeNoted(metaHandle, (m) => {
      for (const ch of changes) {
        if (!INLINE_COLLECTIONS.includes(ch.collection)) continue
        const key = MODEL_KEY[ch.collection]!
        if (!m[key]) m[key] = {}
        const coll = m[key] as Record<string, unknown>
        if (ch.kind === 'deleted') {
          delete coll[ch.id]
          if (ch.collection === 'decisionRecord' && m.decisionRecordShardUrls?.length) {
            if (!m.deletedDecisionRecordIds) m.deletedDecisionRecordIds = []
            const deleted = m.deletedDecisionRecordIds
            if (!deleted.includes(ch.id)) deleted.push(ch.id)
          }
        } else {
          const v = (theirs[key] as Record<string, unknown>)[ch.id]
          if (v !== undefined) coll[ch.id] = v
          if (ch.collection === 'decisionRecord' && m.deletedDecisionRecordIds) {
            const index = m.deletedDecisionRecordIds.indexOf(ch.id)
            if (index >= 0) m.deletedDecisionRecordIds.splice(index, 1)
          }
        }
      }
    })
    // objects/connections → edits-overlay upsert + delete tombstones.
    for (const collKey of ['objects', 'connections'] as const) {
      const chCollection: ChangeCollection = collKey === 'objects' ? 'object' : 'connection'
      const tombField = collKey === 'objects' ? 'deletedObjectIds' : 'deletedConnectionIds'
      const upserts = changes.filter((c) => c.collection === chCollection && c.kind !== 'deleted')
      const deletes = changes.filter((c) => c.collection === chCollection && c.kind === 'deleted')

      if (upserts.length) {
        const values: Record<string, unknown> = {}
        for (const change of upserts) {
          const value = (theirs[collKey] as Record<string, unknown>)[change.id]
          if (value !== undefined) values[change.id] = value
        }
        const overlayDocumentIds = await writeOverlayEntities(
          repo,
          metaHandle as unknown as DocHandle<OverlayMetaLike>,
          collKey,
          values,
          undefined,
          options.onDocumentTouched,
          options.claim,
          // A summary parent: fresh segments only, each declaring its own
          // batch — never the head its clients are writing (`writeOverlayEntities`).
          summaryRegistry ? `draft-merge-${randomUUID()}` : undefined,
        )
        for (const documentId of overlayDocumentIds) touchedDocumentIds.add(documentId)
        if (summaryRegistry) {
          options.onSummarySegments?.(overlayDocumentIds.map((documentId) => ({
            documentId: String(documentId), kind: collKey === 'objects' ? 'object-overlay' as const : 'connection-overlay' as const,
          })))
        }
        // Un-tombstone any re-created/re-edited id, else the read model's tombstone pass
        // (applied LAST) would silently delete the value we just wrote — the list
        // `foldCollection` reads in compaction.ts.
        const upsertIds = new Set(upserts.map((c) => c.id))
        changeNoted(metaHandle, (m) => {
          const arr = m[tombField] as string[] | undefined
          if (!arr) return
          for (let i = arr.length - 1; i >= 0; i--) if (upsertIds.has(arr[i])) arr.splice(i, 1)
        })
      }
      if (deletes.length) {
        changeNoted(metaHandle, (m) => {
          if (!m[tombField]) m[tombField] = []
          const arr = m[tombField] as string[]
          const have = new Set(arr)
          for (const ch of deletes) if (!have.has(ch.id)) { arr.push(ch.id); have.add(ch.id) }
        })
        const overlayDocumentIds = await deleteOverlayEntities(
          repo,
          metaHandle as unknown as DocHandle<OverlayMetaLike>,
          collKey,
          deletes.map((change) => change.id),
          options.onDocumentTouched,
        )
        for (const documentId of overlayDocumentIds) touchedDocumentIds.add(documentId)
      }
    }
  }

  // --- Diagrams ---
  const shardUrls = root.shardUrls ?? []
  const diagramChanges = changes.filter((c) => c.collection === 'diagram')
  const createdIds = new Set(diagramChanges.filter((c) => c.kind === 'created').map((c) => c.id))
  const updatedIds = new Set(diagramChanges.filter((c) => c.kind === 'updated').map((c) => c.id))
  const layoutByDiag = groupByDiagram(changes.filter((c) => c.collection === 'layout'))
  const routeByDiag = groupByDiagram(changes.filter((c) => c.collection === 'route'))
  const flowByDiag = groupByDiagram(changes.filter((c) => c.collection === 'flow'))
  const inbox = summaryRegistry ? new SummaryInboxWriter(repo, summaryMeta!, ours, options.claim, track) : null
  const registryHolds = async (id: string): Promise<boolean> => inbox
    ? inbox.holds(id)
    : !!(await findRegistryShardWithDiagram(repo, shardUrls, id))

  // created — clone the draft's DiagramDoc (strip checkpoints) + add a registry stub.
  // Three phases on purpose — create + flush every copy, claim them as ONE
  // batch (a merge can copy N diagrams), and only then publish the registry
  // stubs. A claim throw
  // aborts the merge BEFORE any published link points at an unclaimed copy;
  // the flushed orphans are GC fodder, not holes.
  const createdCopies: Array<{
    id: string
    dmeta: Record<string, unknown>
    handle: DocHandle<Record<string, unknown>>
    scopes: unknown
  }> = []
  for (const ch of diagramChanges.filter((c) => c.kind === 'created')) {
    if (await registryHolds(ch.id)) continue // dedupe (idempotent)
    const dmeta = theirs.diagrams[ch.id]?.meta as Record<string, unknown> | undefined
    if (!dmeta) continue
    const supplied = options.diagramContent?.(ch.id)
    const docUrl = dmeta.docUrl as string | undefined
    if (!supplied && (!docUrl || !isValidAutomergeUrl(docUrl))) continue
    const copy = plain(supplied ?? await readDoc<Record<string, unknown>>(repo, docUrl!)) as Record<string, unknown>
    copy.checkpoints = [] // their heads reference the draft's history; the clone lacks it
    const docHandle = createMergeDocument<Record<string, unknown>>(repo, options.claim, copy)
    await docHandle.whenReady()
    track(docHandle)
    await repo.flush([docHandle.documentId])
    createdCopies.push({ id: ch.id, dmeta, handle: docHandle, scopes: copy.objectScopes })
  }
  if (createdCopies.length > 0 && options.claim) {
    await notifyWorkspaceDocumentsCreated({
      ...options.claim.workspace,
      rootUrl: options.claim.rootUrl,
      documentIds: createdCopies.map((copy) => String(copy.handle.documentId)),
    })
  }
  for (const created of createdCopies) {
    if (inbox) {
      inbox.add(created.id, stubFrom(created.dmeta, created.handle.url, created.scopes))
      continue
    }
    const shard = track(await findOrCreateRegistryShard(repo, rootHandle, options.claim))
    track(rootHandle)
    changeNoted(shard, (s) => {
      s.diagrams[created.id] = stubFrom(created.dmeta, created.handle.url, created.scopes)
    })
  }

  // deleted — remove the registry stub only (orphan doc is GC'd later). On a
  // summary parent the stub lives in a frozen baseline shard: tombstoned.
  const deletedDiagramIds = diagramChanges.filter((c) => c.kind === 'deleted').map((c) => c.id)
  if (inbox && deletedDiagramIds.length) {
    changeNoted(summaryMeta!, (m) => {
      if (!m.deletedDiagramIds) m.deletedDiagramIds = []
      const list = m.deletedDiagramIds as string[]
      const have = new Set(list)
      for (const id of deletedDiagramIds) if (!have.has(id)) { list.push(id); have.add(id) }
    })
  }
  for (const ch of inbox ? [] : diagramChanges.filter((c) => c.kind === 'deleted')) {
    const shard = await findRegistryShardWithDiagram(repo, shardUrls, ch.id)
    if (shard) {
      track(shard)
      changeNoted(shard, (s) => { delete s.diagrams[ch.id] })
    }
  }

  // updated settings/composition + per-id layout/route/flow deltas, per touched non-created diagram.
  const touched = new Set<string>(
    [...updatedIds, ...layoutByDiag.keys(), ...routeByDiag.keys(), ...flowByDiag.keys()].filter((id) => !createdIds.has(id))
  )
  for (const id of touched) {
    const td = theirs.diagrams[id]?.detail
    if (!td) continue
    const curUrl = (ours.diagrams[id]?.meta as { docUrl?: string } | undefined)?.docUrl
    if (!curUrl || !isValidAutomergeUrl(curUrl)) {
      // The live model deleted this diagram, but the draft kept + edited it (a conflict the
      // user resolved to keep-mine) → resurrect by cloning the draft's diagram doc.
      if (await registryHolds(id)) continue // already present
      const dmeta = theirs.diagrams[id]?.meta as Record<string, unknown> | undefined
      const draftDocUrl = dmeta?.docUrl as string | undefined
      if (!dmeta || !draftDocUrl || !isValidAutomergeUrl(draftDocUrl)) continue
      const copy = plain(await readDoc<Record<string, unknown>>(repo, draftDocUrl)) as Record<string, unknown>
      copy.checkpoints = []
      const docHandle = createMergeDocument<Record<string, unknown>>(repo, options.claim, copy)
      await docHandle.whenReady()
      track(docHandle)
      await repo.flush([docHandle.documentId])
      // Claimed before the stub publishes its link (singular — the
      // keep-mine resurrection is per-conflict, never a bulk path).
      if (options.claim) {
        await notifyWorkspaceDocumentsCreated({
          ...options.claim.workspace,
          rootUrl: options.claim.rootUrl,
          documentIds: [String(docHandle.documentId)],
        })
      }
      if (inbox) {
        inbox.add(id, stubFrom(dmeta, docHandle.url, copy.objectScopes))
        continue
      }
      const shard = track(await findOrCreateRegistryShard(repo, rootHandle, options.claim))
      track(rootHandle)
      changeNoted(shard, (s) => { s.diagrams[id] = stubFrom(dmeta, docHandle.url, copy.objectScopes) })
      continue
    }
    const doc = track(await find<DiagramDocLike>(repo, curUrl))
    changeNoted(doc, (d) => {
      if (updatedIds.has(id)) {
        // Wholesale-replace settings: clear any current scalar setting the draft removed,
        // then apply the draft's. (Additive assignment would leave a cleared field stale.)
        for (const k of Object.keys(d)) {
          if (!DIAGRAM_NON_SETTINGS.has(k) && !isRouteField(k) && !(k in td.settings)) delete d[k]
        }
        for (const [k, v] of Object.entries(td.settings)) if (k !== 'objectScopes') d[k] = v
        // Per-diagram scope overrides merge KEY BY KEY into the existing map,
        // never replace or delete it: a deleted or replaced Automerge map drops
        // a peer's concurrent override. Absent in the draft = no overrides.
        // Only create the map when the draft actually carries overrides (an
        // unrelated settings merge creating `{}` would race a peer's first one).
        const draftScopes = (td.settings.objectScopes ?? {}) as Record<string, unknown>
        if (!d.objectScopes && Object.keys(draftScopes).length) d.objectScopes = {}
        const liveScopes = d.objectScopes as Record<string, unknown> | undefined
        if (liveScopes) {
          for (const k of Object.keys(liveScopes)) if (!(k in draftScopes)) delete liveScopes[k]
          for (const [k, v] of Object.entries(draftScopes)) if (liveScopes[k] !== v) liveScopes[k] = v
        }
        d.objectIds = td.objectIds
        d.connectionIds = td.connectionIds
        d.groupIds = td.groupIds
      }
      if (!d.layouts) d.layouts = {}
      const layouts = d.layouts
      for (const ch of layoutByDiag.get(id) ?? []) {
        if (ch.kind === 'deleted') delete layouts[ch.id]
        else { const v = td.layouts?.[ch.id]; if (v !== undefined) layouts[ch.id] = v }
      }
      for (const ch of routeByDiag.get(id) ?? []) {
        const v = ch.kind === 'deleted' ? undefined : td.lowerRouting?.[ch.id]
        if (v !== undefined || ch.kind === 'deleted') setRoute(d, ch.id, v, ours.diagrams[id]?.detail?.lowerRouting?.[ch.id])
      }
      if (!d.flows) d.flows = {}
      const flows = d.flows
      for (const ch of flowByDiag.get(id) ?? []) {
        if (ch.kind === 'deleted') delete flows[ch.id]
        else { const v = td.flows?.[ch.id]; if (v !== undefined) flows[ch.id] = v }
      }
    })
    // Keep the registry stub's denormalized name/type/composition in sync for
    // an update. On a summary parent the stub lives in a frozen baseline or a
    // server-owned head: re-expressed through the merge's inbox, as a client's
    // stub patch is — else the next pass of that head would
    // write the old stub back over the row.
    if (inbox && updatedIds.has(id)) {
      const dmeta = theirs.diagrams[id]?.meta as Record<string, unknown> | undefined
      if (dmeta) inbox.add(id, stubFrom(dmeta, curUrl, td.settings.objectScopes))
    }
    if (updatedIds.has(id) && root.registrySummaryOnly !== true) {
      const dmeta = theirs.diagrams[id]?.meta as Record<string, unknown> | undefined
      const shard = await findRegistryShardWithDiagram(repo, shardUrls, id)
      if (dmeta && shard) {
        track(shard)
        changeNoted(shard, (s) => {
          const stub = s.diagrams[id]
          if (!stub) return
          stub.name = dmeta.name
          stub.type = dmeta.type
          stub.objectIds = dmeta.objectIds ?? []
          stub.connectionIds = dmeta.connectionIds ?? []
          stub.groupIds = dmeta.groupIds ?? []
          // Mirror exactly: clear parentObjectId when the draft un-nested the diagram,
          // else the denormalized stub (read by the projector) drifts from the doc.
          if (dmeta.parentObjectId !== undefined) stub.parentObjectId = dmeta.parentObjectId
          else if ('parentObjectId' in stub) delete stub.parentObjectId
          // From the doc just written (`td.settings` carries the overrides),
          // not `dmeta`: the stub copy must follow clears as well as sets.
          syncStubObjectScopes(stub as unknown as Record<string, unknown>, td.settings.objectScopes)
        })
      }
    }
  }
  if (inbox) await inbox.publish()
  return [...touchedDocumentIds]
}

/**
 * the registry writes of a merge into a SUMMARY parent, the way its
 * clients write them: entries go into a registry INBOX the merge creates — one writer, this
 * merge — declared in `ModelMeta.registryInboxUrls`, and the parent's static
 * projector folds it into the server-owned head (claims, rotation, ledger).
 * Entries carry no `editedAt` stamps: the fold stamps an unstamped entry with
 * its own clock, i.e. orders it by arrival (§10, "An entry its inbox carries
 * NO stamps for").
 *
 * Order, as every publisher here: each inbox is created, FLUSHED and CLAIMED
 * before the ModelMeta names it, and the DiagramDocs its entries name were
 * flushed and claimed before it (the caller's three phases). A re-created id
 * is spliced out of `deletedDiagramIds` in the same ModelMeta change.
 */
class SummaryInboxWriter {
  private readonly entries = new Map<string, Record<string, unknown>>()
  private inboxes: Array<Record<string, unknown>> | null = null

  constructor(
    private readonly repo: Repo,
    private readonly meta: DocHandle<MetaLike>,
    private readonly ours: FullModel,
    private readonly claim: MergeClaimContext | undefined,
    private readonly track: <T extends DocHandle<unknown>>(handle: T) => T,
  ) {}

  /** The id is already in the parent: projected (`ours`), or in an inbox
   * the ModelMeta declares (a merge retried before its fold ran). */
  async holds(id: string): Promise<boolean> {
    if (this.ours.diagrams[id]) return true
    if (this.entries.has(id)) return true
    if (!this.inboxes) {
      this.inboxes = []
      const urls = (this.meta.doc()?.registryInboxUrls ?? []) as unknown[]
      for (const url of urls) {
        if (typeof url !== 'string' || !isValidAutomergeUrl(url)) continue
        try {
          const doc = (await find<RegistryShardDoc>(this.repo, url)).doc()
          if (doc?.diagrams) this.inboxes.push(doc.diagrams)
        } catch (error) {
          // An inbox that never arrived holds nothing this merge could see;
          // said, never silent (durability lens N6): a transient failure here
          // can duplicate an entry the fold then resolves by arrival.
          console.warn(JSON.stringify({ event: 'draft.merge.inbox_unreadable', url, error: String(error) }))
        }
      }
    }
    return this.inboxes.some((diagrams) => !!diagrams[id])
  }

  add(id: string, stub: Record<string, unknown>): void {
    this.entries.set(id, stub)
  }

  async publish(): Promise<void> {
    if (!this.entries.size) return
    const all = [...this.entries]
    const created: Array<DocHandle<RegistryShardDoc & { registryInbox: number }>> = []
    for (let start = 0; start < all.length; start += SHARD_SIZE) {
      const diagrams = Object.fromEntries(all.slice(start, start + SHARD_SIZE).map(([id, stub]) => [id, plain(stub)]))
      const handle = createMergeDocument(this.repo, this.claim, { diagrams, registryInbox: 1 })
      await handle.whenReady()
      this.track(handle)
      await this.repo.flush([handle.documentId])
      created.push(handle)
    }
    if (this.claim) {
      await notifyWorkspaceDocumentsCreated({
        ...this.claim.workspace,
        rootUrl: this.claim.rootUrl,
        documentIds: created.map((handle) => String(handle.documentId)),
      })
    }
    const ids = new Set(this.entries.keys())
    changeNoted(this.meta, (m) => {
      if (!m.registryInboxUrls) m.registryInboxUrls = []
      const urls = m.registryInboxUrls as string[]
      for (const handle of created) if (!urls.includes(handle.url)) urls.push(handle.url)
      const tombstones = m.deletedDiagramIds as string[] | undefined
      if (tombstones) {
        for (let i = tombstones.length - 1; i >= 0; i--) if (ids.has(tombstones[i])) tombstones.splice(i, 1)
      }
    })
  }
}

/**
 * Apply and durably persist only the documents touched by this merge.
 *
 * A busy server repo intentionally contains handles that are still loading. Calling
 * `repo.flush()` without an allow-list tries to read every cached handle and throws
 * `DocHandle is not ready`, after the merge mutations have already been applied. Keeping
 * the durability boundary scoped makes the operation independent of unrelated workspaces.
 */
export async function applyChangesetDurably(
  repo: Repo,
  currentRootUrl: string,
  theirs: FullModel,
  ours: FullModel,
  changes: DraftChange[],
  options: MergeDurabilityOptions = {},
): Promise<DocumentId[]> {
  const leaseOwner = options.residency ? `draft-merge:${randomUUID()}` : null
  const summarySegments: Array<{ documentId: string; kind: 'object-overlay' | 'connection-overlay' }> = []
  const retain = leaseOwner
    ? (handle: DocHandle<unknown>) => options.residency!.acquire(
        handle,
        leaseOwner,
        options.workspace ?? 'draft-merge',
      )
    : undefined
  try {
    return await withWriteLedger(repo, async (confirm) => {
      const touchedDocumentIds = await applyChangeset(
        repo,
        currentRootUrl,
        theirs,
        ours,
        changes,
        {
          onDocumentTouched: retain,
          claim: options.claim,
          onSummarySegments: (segments) => { summarySegments.push(...segments) },
          diagramContent: options.diagramContent,
        },
      )
      await confirm()
      // The fresh overlay segments of a summary parent, allow-listed
      // and ENQUEUED once durable — AFTER the flush that published them in the
      // ModelMeta. Saved before any allow-list row named them, they have no
      // queue row of their own (the storage adapter enqueues allow-listed
      // documents only), so neither a pass nor the recovery tick would project
      // their values after a restart: measured on the integration test, the
      // merged values never reached `ro_*`. The registry rotation's discipline
      // (claim, allow-list, enrol).
      if (summarySegments.length && options.claim) {
        await registerStaticReadModelDocuments(pool, options.claim.workspace, summarySegments)
        await pool.query(
          `INSERT INTO read_model_static_document_queue (landscape_id, version_id, document_id, revision, projected_revision, enqueued_at)
           SELECT $1, $2, document_id, 1, 0, now() FROM unnest($3::text[]) AS document_id
           ON CONFLICT (landscape_id, version_id, document_id) DO NOTHING`,
          [options.claim.workspace.landscapeId, options.claim.workspace.versionId, summarySegments.map((segment) => segment.documentId)],
        )
      }
      return touchedDocumentIds
    }, options.confirmTimeoutMs, options.beforeChange)
  } finally {
    if (leaseOwner) options.residency!.releaseOwner(leaseOwner)
  }
}

export type MergeOutcome =
  | { ok: true; versionId: string }
  | { ok: false; conflicts: DraftConflict[] }
  | { ok: false; blocked: string; code?: typeof MERGE_TWO_OWNERS_CODE }

export async function applyMerge(
  repo: Repo,
  landscapeId: string,
  draftId: string,
  resolutions: Resolutions = {},
  durability: MergeDurabilityOptions = {},
): Promise<MergeOutcome | null> {
  // One merge of a given draft at a time in this process: the second finds
  // the draft merged (or the deep merge's recorded snapshot) instead of
  // re-applying alongside the first (`withDraftMergeLock`).
  try {
    return await withDraftMergeLock(`${landscapeId}/${draftId}`, () => applyMergeOnce(repo, landscapeId, draftId, resolutions, durability))
  } catch (error) {
    if (error instanceof MergeTwoOwnersError) return { ok: false, blocked: error.message, code: error.code }
    throw error
  }
}

/** What an incomplete document lost would be compared as deleted, and
 * the merge would write that deletion. */
async function incompleteForMerge(parent: WorkspaceKey, draftId: string): Promise<{ ok: false; blocked: string } | null> {
  for (const key of [parent, { landscapeId: parent.landscapeId, versionId: draftId }]) {
    const incomplete = await incompleteDocumentsOf(pool, key)
    if (!incomplete.size) continue
    noteRefusedMaintenance('draft-merge', key, incomplete)
    return { ok: false, blocked: `A stored document of ${key.versionId === draftId ? 'this draft' : 'the live model'} is incomplete, so the merge could delete what it lost. Ask an administrator to look at the workspace.` }
  }
  return null
}

/** Opens every stored document `applyChangeset` will read, copy or edit. A deep
 * draft is compared from `ro_*`, so the merge could be the first to read one
 * short: its copy would look whole, and a map it recreates would hide the one
 * that comes back. `applyMerge.test.ts` holds the two lists together. */
export async function openMergedDocuments(repo: Repo, parentRootUrl: string, ours: FullModel, theirs: FullModel, changes: DraftChange[]): Promise<void> {
  const docUrlIn = (model: FullModel, id: string): string | undefined => {
    const url = (model.diagrams[id]?.meta as { docUrl?: string } | undefined)?.docUrl
    return url && isValidAutomergeUrl(url) ? url : undefined
  }
  const ids = new Set(changes.map((c) => (c.collection === 'diagram' ? c.id : c.diagramId)).filter((id) => id !== undefined))
  for (const id of ids) {
    const url = theirs.diagrams[id] && (docUrlIn(ours, id) ?? docUrlIn(theirs, id))
    if (url) await find(repo, url)
  }
  const root = (await find<RootLike>(repo, parentRootUrl)).doc()
  const meta = root?.modelMetaUrl && isValidAutomergeUrl(root.modelMetaUrl) ? await find<MetaLike>(repo, root.modelMetaUrl) : null
  if (!meta && root?.modelUrl && isValidAutomergeUrl(root.modelUrl)) await find(repo, root.modelUrl)
  const summary = root?.registrySummaryOnly === true
  for (const [collection, field] of [['object', 'objects'], ['connection', 'connections']] as const) {
    const mine = changes.filter((change) => change.collection === collection)
    if (!meta || !mine.length) continue
    // A deletion goes through every segment; a value goes to the head, or to a
    // new segment on a summary parent.
    const segments = overlaySegmentUrls(meta.doc(), field)
    for (const url of mine.some((change) => change.kind === 'deleted') ? segments : summary ? [] : segments.slice(-1)) await find(repo, url)
  }
  const inbox = summary && meta ? new SummaryInboxWriter(repo, meta, ours, undefined, (handle) => handle) : null
  // Its entry: when the diagram itself changed, or is brought back.
  const entries = new Set(changes.filter((change) => change.collection === 'diagram').map((change) => change.id))
  for (const id of ids) {
    if (!entries.has(id) && docUrlIn(ours, id)) continue
    if (inbox) await inbox.holds(id)
    else await findRegistryShardWithDiagram(repo, root?.shardUrls ?? [], id)
  }
}

/** The lease can leave while the merge applies: stop at the next change. */
export function whileOwned(owners: MergeOwners): BeforeChange {
  return (changed) => {
    const lost = owners.lost()
    if (lost) throw new WriteAuthorityLostError(lost, changed ? 'a part of the merge, which the next attempt completes' : undefined)
  }
}

async function applyMergeOnce(
  repo: Repo,
  landscapeId: string,
  draftId: string,
  resolutions: Resolutions,
  durability: MergeDurabilityOptions,
): Promise<MergeOutcome | null> {
  const { rows } = await pool.query<{
    root_url: string
    parent_version_id: string | null
    base_manifest: DraftBaseManifest | null
    label: string
    status: string
  }>(
    `SELECT root_url, parent_version_id, base_manifest, label, status
     FROM versions WHERE id = $1 AND landscape_id = $2 AND kind = 'draft'`,
    [draftId, landscapeId]
  )
  if (rows.length === 0) return null
  const { root_url: draftRootUrl, parent_version_id: parentVersionId, base_manifest: baseManifest, label: draftLabel, status } = rows[0]
  if (status === 'merged') return { ok: true, versionId: '' } // idempotent — already merged
  // A deep draft still being copied has no root yet.
  if (status === VERSION_COPY_PREPARING_STATUS) return { ok: false, blocked: DEEP_DRAFT_NOT_READY_MESSAGE }
  if (status !== 'active') return null // discarded/archived drafts are not mergeable
  if (!baseManifest || !parentVersionId) return null

  // The merge applies the changeset onto the draft's PARENT root IN PLACE (the root the
  // Changes UI diffed against). If the landscape's default version was repointed away from
  // that parent since the draft forked, merging in place would land on a non-default version
  // — invisible to everyone on 'current'. Block rather than silently mis-merge.
  const { rows: lrows } = await pool.query<{ default_version_id: string | null; org_id: string | null }>(
    'SELECT default_version_id, org_id FROM landscapes WHERE id = $1',
    [landscapeId]
  )
  if (lrows.length === 0) return null
  if (lrows[0].default_version_id !== parentVersionId) {
    return { ok: false, blocked: 'The live model moved to a different version since this draft was created. Re-create the draft from the current model to merge.' }
  }

  const { rows: prow } = await pool.query<{ root_url: string }>(
    'SELECT root_url FROM versions WHERE id = $1 AND landscape_id = $2',
    [parentVersionId, landscapeId]
  )
  const parentRootUrl = prow[0]?.root_url
  if (!parentRootUrl) return null

  // BOTH HALVES MUST BE HERE BEFORE EITHER IS READ. Every door ends here: the
  // HTTP handler (which also asks through `placeMergeWrite`), the direct tool
  // door, `/mcp` and the agent loops. Asked again after the reads, below.
  const parentWorkspace: WorkspaceKey = { landscapeId, versionId: parentVersionId }
  const owners = await requireMergeOwners({
    db: pool, ...installedOwnership(), parent: parentWorkspace, draft: { landscapeId, versionId: draftId },
  }).catch((error: unknown) => {
    if (error instanceof WriteAuthorityUnavailableError && error.workspace === parentWorkspace) noteRefusedBeforeOpen(error.reason)
    throw error
  })

  // A DEEP (non-sparse) merge snapshots the parent via forkRoot; on a
  // summary parent that fork mints a flag-without-static-row twin — the exact
  // data-loss state fsck's summary-static-coherence check reports. This shape
  // only arises when the parent was PROMOTED to summary after the deep draft
  // forked, and by then `materializeFullModel(parent)` would compute `ours`
  // from a partial registry anyway (a wrong diff, not just a bad snapshot).
  // Refuse BEFORE materialization, before applyChangesetDurably mutates the
  // parent, and before the snapshot — nothing is created or written. The
  // sparse path (isSparseDraftManifest, which never snapshots) is untouched.
  // `blocked` is applyMerge's typed refusal channel; the route maps it to 409.
  // a deep draft of a summary parent (its asynchronous copy) has
  // its own merge — never the fork snapshot below, which a summary parent
  // refuses.
  const incomplete = await incompleteForMerge(parentWorkspace, draftId)
  if (incomplete) return incomplete
  if (isDeepStaticDraftManifest(baseManifest)) {
    return applyDeepDraftMerge(repo, {
      landscapeId, draftId, draftRootUrl, parentVersionId, parentRootUrl, manifest: baseManifest,
    }, draftLabel, resolutions, durability, owners)
  }
  if (!isSparseDraftManifest(baseManifest) && await isSummaryOnlyRoot(repo, parentRootUrl)) {
    return { ok: false, blocked: SUMMARY_FORK_UNSUPPORTED_MESSAGE }
  }

  // Re-materialize + recompute the diff against the SAME parent the Changes UI used.
  let base: FullModel
  let ours: FullModel
  let theirs: FullModel
  if (isSparseDraftManifest(baseManifest)) {
    ({ base, ours, theirs } = await materializeSparseDraftModels(
      repo, pool, landscapeId, draftId, draftRootUrl, parentVersionId, baseManifest,
    ))
  } else {
    const atHeads: HeadsMap = {}
    for (const d of (baseManifest as RootManifest).docs) atHeads[d.url] = d.heads
    base = await materializeFullModel(repo, baseManifest.rootUrl, atHeads)
    ours = await materializeFullModel(repo, parentRootUrl)
    theirs = await materializeFullModel(repo, draftRootUrl)
  }
  const diff = diffModels(base, ours, theirs)
  // Again, now that every document the merge reads is loaded.
  await openMergedDocuments(repo, parentRootUrl, ours, theirs, diff.changes)
  const loadedIncomplete = await incompleteForMerge(parentWorkspace, draftId)
  if (loadedIncomplete) return loadedIncomplete
  // Gate on conflicts, honouring the user's per-conflict resolutions. `appliedChanges`
  // drops every change the user chose to keep-live; unresolved conflicts block (409).
  const { blocked, appliedChanges } = resolveConflicts(diff, resolutions)
  if (blocked) return { ok: false, conflicts: blocked }

  // THE AUTHORITY TO WRITE THE PARENT, ASKED HERE TOO. The HTTP handler asks
  // it first through `placeMergeWrite`; the direct AI tool door is routed to
  // the parent's owner, and an agent loop or `/mcp` relays there. All of them
  // decide BEFORE this point, and the lease can move in between. A scope
  // refused here has minted nothing — the atomic "wrote: nothing" refusal —
  // and a scope granted here fences every document the merge creates on the
  // parent (diagram copies, registry shards, overlay segments) under the
  // parent's lease until their claims commit. The parent's EXISTING documents
  // are fenced by their durable rows, as before.
  // The DRAFT is asked again as well: its slot can leave while it is read.
  const lost = owners.lost()
  if (lost) throw new WriteAuthorityLostError(lost)
  const parentScope = openBootstrapScope(parentWorkspace, { kind: 'forker', workspace: parentWorkspace })

  // Apply onto the parent root in place (CRDT-idempotent), then snapshot the merged state.
  try {
    await applyChangesetDurably(repo, parentRootUrl, theirs, ours, appliedChanges, {
      beforeChange: whileOwned(owners),
      ...durability,
      workspace: durability.workspace ?? `${landscapeId}/${parentVersionId}`,
      claim: durability.claim ?? {
        workspace: parentWorkspace,
        rootUrl: parentRootUrl,
        scope: parentScope,
      },
    })
    if (isSparseDraftManifest(baseManifest)) {
      // Deep-snapshotting the 30k-diagram immutable baseline would reintroduce the
      // O(N) failure this path removes. The parent remains the canonical baseline
      // plus durable overlays; the reviewed draft lifecycle is committed here.
      await pool.query(
        `UPDATE versions SET status = 'merged'
         WHERE id = $1 AND landscape_id = $2 AND kind = 'draft' AND status = 'active'`,
        [draftId, landscapeId],
      )
      return { ok: true, versionId: parentVersionId }
    }
  } catch (err) {
    // A failure BETWEEN a copy's or segment's mint and its autocommit claim
    // (inside `applyChangesetDurably`) is the one place the transaction's
    // catch below cannot reach; without this the parent scope's notes would
    // stay LIVE forever. Retired, they still answer
    // the fence for any late save and are evicted ahead of live entries.
    parentScope.retire()
    throw err
  }
  // Automerge writes — BEFORE the DB tx.
  // The snapshot's id BEFORE its fork: every forked document is named for
  // `(landscapeId, snapshotId)` (`bootstrapMint.ts`), so a snapshot whose
  // transaction below never commits is reaped by `mintedOrphanReaper.ts`
  // rather than surviving as a permanent orphan.
  const snapshotId = randomBytes(12).toString('base64url')
  // The snapshot is forked UNDER THE PARENT'S LEASE: its own workspace has no
  // row and therefore no lease, and the parent is what this merge is
  // authorised to write. `forkRoot` flushes BEFORE the transaction below
  // claims, and every one of those flushes meets the fence with the parent's key.
  const snapshotScope = openBootstrapScope(
    { landscapeId, versionId: snapshotId },
    { kind: 'forker', workspace: parentWorkspace },
  )
  const { rootUrl: snapshotRootUrl, createdDocumentIds: snapshotDocumentIds } = await forkRoot(
    repo, parentRootUrl, snapshotScope,
  )

  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    await client.query(
      `INSERT INTO versions (id, landscape_id, label, root_url, parent_version_id)
       VALUES ($1, $2, $3, $4, $5)`,
      [snapshotId, landscapeId, `Merge: ${draftLabel}`, snapshotRootUrl, parentVersionId]
    )
    // `AND status = 'active'` makes a concurrent/double merge a no-op: the 2nd request's
    // UPDATE matches 0 rows, so we ROLLBACK (undoing this request's snapshot insert in the
    // same tx) rather than minting a duplicate "Merge:" version. The losing fork is orphaned
    // (GC reclaims it).
    const upd = await client.query(
      `UPDATE versions SET status = 'merged' WHERE id = $1 AND landscape_id = $2 AND kind = 'draft' AND status = 'active'`,
      [draftId, landscapeId]
    )
    if ((upd.rowCount ?? 0) === 0) {
      await client.query('ROLLBACK')
      // The losing fork is an orphan for the reaper; its notes become residue.
      snapshotScope.retire()
      return { ok: true, versionId: '' } // another request already merged this draft
    }
    // The snapshot version is claimed AND covered inside the same
    // transaction as its versions row — the three commit or vanish together
    // (a lost race above rolls all of it back; the fork stays an orphan for
    // GC). Freshly forked ids colliding is corruption: throw, roll back.
    const claims = await claimWorkspaceDocuments(
      client, { landscapeId, versionId: snapshotId }, snapshotDocumentIds,
    )
    if (claims.missingVersion || claims.foreign.length > 0) {
      throw new Error(claims.missingVersion
        ? 'snapshot claim ran without its versions row'
        : `snapshot documents already owned elsewhere (first: ${claims.foreign[0]!.documentId})`)
    }
    // The local write-through is DEFERRED past COMMIT: inside the tx the
    // marker is not durable, and a rollback would leave this process serving
    // "covered" from cache for a marker that never existed. Replayed below,
    // BEFORE notifyWorkspaceCreated, whose registration consults it.
    const covered = await coverWorkspace(
      client, { landscapeId, versionId: snapshotId }, '0', { deferLocalWriteThrough: true },
    )
    await client.query('COMMIT')
    if (covered) noteCoveredLocally({ landscapeId, versionId: snapshotId })
    // THE PLACEMENT NOTES ARE PURGED HERE, AFTER COMMIT, AND NOWHERE EARLIER.
    // The autocommit publishers purge inside
    // `notifyWorkspaceDocumentsCreated`; this one claims on the transaction
    // client, so the moment its rows are DURABLE is this line — the same reason
    // `noteCoveredLocally` is deferred past COMMIT just above. Purging inside
    // `claimWorkspaceDocuments` would leave a rolled-back snapshot with neither
    // a row nor a note, admitted unconditionally.
    purgeServerCreationPlacement([...claims.claimed, ...claims.alreadyOurs])
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {})
    // The snapshot's documents are durable and unclaimed: residue for the
    // reaper, and their notes stay readable so any late save is still fenced.
    snapshotScope.retire()
    // The parent scope's documents (a rotated overlay segment) are claimed by
    // their own autocommit as they are created, so their notes are normally
    // purged already; a failure between a segment's mint and its claim is the
    // one case this reaches, and it must not leave a LIVE note behind.
    parentScope.retire()
    throw err
  } finally {
    client.release()
  }

  const snapshot: WorkspaceKey = { landscapeId, versionId: snapshotId }
  await registerSnapshotScope(lrows[0].org_id, snapshot, durability.scopeRegistrationDeadlineMs ?? SNAPSHOT_SCOPE_DEADLINE_MS)

  // Without notifyWorkspaceCreated, sibling displaced scans would stay blind to
  // the snapshot version for the version-list TTL. Notify now that everything
  // is durable; the covered
  // marker (written in the transaction above) makes the registration skip the
  // priming walk. AFTER the scope: this also drops the process's access cache,
  // and a reader that recomputed it before the scope existed would cache the
  // refusal. Guarded: the merge is durable, so a throwing observer must not
  // turn its answer into an error.
  try {
    notifyWorkspaceCreated({ ...snapshot, rootUrl: snapshotRootUrl })
  } catch (error) {
    console.warn(JSON.stringify({ event: 'draft.merge.announcement_failed', ...snapshot, error: String(error) }))
  }

  return { ok: true, versionId: snapshotId }
}

/**
 * The bound on a merge's wait for its snapshot's scope, all its queries
 * together. Above the primary pool's 10 s checkout (`DB_CONNECTION_TIMEOUT_MS`
 * default), so a pool exhausted from the first query is reported as itself
 * rather than as this deadline; low enough to leave the merge itself 33 of the
 * 45 s a routed write has in all (`ROUTED_WRITE_HEADER_DEADLINE_MS`).
 */
export const SNAPSHOT_SCOPE_DEADLINE_MS = 12_000

/**
 * The RBAC scope of a merge's snapshot version: without it no org-admin or
 * landscape grant reaches the version. Same owner rule as the boot backfill
 * (`ensureScopesForExistingWorkspaces`).
 *
 * AFTER the merge's COMMIT and off its client, like the other creation paths:
 *  - `scopes` is a GLOBAL table and that transaction writes CELL tables (the
 *    claims, the coverage marker); the home rule allows no new mix of the two;
 *  - a rolled-back merge, the lost double-merge race included, never gets here.
 *
 * Never throws, and never holds the answer past `deadlineMs`: the merge is
 * durable and its draft `merged`, so an error answer would report a merge that
 * happened as failed, and a retry short-circuits without coming back here.
 * Without its scope the version cannot be read or synced by anyone but
 * platform admins (the REST write gate alone falls back to the landscape
 * scope) until a server boot runs the backfill, or until the version is made
 * the default: `setDefaultVersion` (`landscapes.ts`) registers the row in the
 * transaction that moves the default. The failure event names the version.
 *
 * The deadline ends the WAIT, not the queries: `pending: true` says they may
 * still finish, and `draft.merge.scope_registration_late` then says how. Until
 * PostgreSQL answers, an abandoned query keeps its pool client. A process that
 * dies meanwhile emits no second event.
 *
 * NOT COVERED:
 *  - the process dying between the commit and the registration, or the
 *    COMMIT's answer being lost (the merge then throws although it committed):
 *    neither emits these events, and the version waits for a boot, or to be
 *    made the default (see above);
 *  - the version or its landscape being deleted while the registration is
 *    pending: a live scope row can remain for it. No access results.
 */
async function registerSnapshotScope(orgId: string | null, snapshot: WorkspaceKey, deadlineMs: number): Promise<void> {
  const registration = (async () => {
    await upsertVersionScope(pool, orgId ?? (await ensureDefaultOrg(pool)), snapshot.landscapeId, snapshot.versionId)
  })()
  let pending = false
  let timer: NodeJS.Timeout | undefined
  try {
    await Promise.race([registration, new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        pending = true
        reject(new Error(`no answer within ${deadlineMs} ms`))
      }, deadlineMs)
    })])
  } catch (error) {
    console.error(JSON.stringify({
      event: 'draft.merge.scope_registration_failed', ...snapshot, pending, error: String(error),
    }))
    if (!pending) return
    const late = (outcome: Record<string, string>) => console.warn(JSON.stringify({
      event: 'draft.merge.scope_registration_late', ...snapshot, ...outcome,
    }))
    void registration.then(
      () => {
        // The announcement dropped this process's access cache too early: a
        // refusal may have been cached since.
        invalidateAllowedWorkspaceKeysCache()
        late({ outcome: 'registered' })
      },
      (lateError) => late({ outcome: 'failed', error: String(lateError) }),
    )
  } finally {
    clearTimeout(timer)
  }
}

/** The production snapshot request: the parent's asynchronous copy with its
 * RBAC scope (`landscapes.ts`), so the snapshot is listed and openable. */
const requestParentSnapshot: SummarySnapshotRequest = async (input) => {
  const { requestSummaryCopy } = await import('../landscapes.js')
  const { rows } = await pool.query<{ org_id: string | null }>('SELECT org_id FROM landscapes WHERE id = $1', [input.landscapeId])
  return requestSummaryCopy(rows[0]?.org_id ?? null, input.landscapeId, input.sourceVersionId, input.label, 'version', input.versionId)
}

/**
 * the deep-draft merge — merge a DEEP draft into its summary parent (`deepDraft.ts` has
 * the account of the base). In order:
 *  1. both workspaces' saved revisions projected (else a retryable refusal);
 *  2. the three-way diff of the draft's captured entities, conflicts gated
 *     by the user's resolutions exactly as for any draft (409 + conflicts);
 *  3. the SNAPSHOT of the parent — its cut taken, durably, before anything
 *     is written into it;
 *  4. the changeset applied onto the parent root in place through the
 *     summary-aware `applyChangeset`: objects and connections into overlay
 *     segments, tombstones and inline collections into its ModelMeta,
 *     diagrams through a registry inbox or a `deletedDiagramIds` tombstone,
 *     DiagramDocs edited in place — never a baseline shard;
 *  5. the draft marked merged.
 * A crash anywhere re-runs from 1: the applied changes drop out of the
 * recomputed diff (or re-apply idempotently), and the recorded snapshot id is
 * re-used.
 */
async function applyDeepDraftMerge(
  repo: Repo,
  sides: DeepDraftSides,
  draftLabel: string,
  resolutions: Resolutions,
  durability: MergeDurabilityOptions,
  owners: MergeOwners,
): Promise<MergeOutcome> {
  const { landscapeId, draftId, parentVersionId, parentRootUrl, manifest } = sides
  if (!manifest.baseInline) return { ok: false, blocked: DEEP_DRAFT_WITHOUT_BASE_MESSAGE }
  const draftKey: WorkspaceKey = { landscapeId, versionId: draftId }
  const parentWorkspace: WorkspaceKey = { landscapeId, versionId: parentVersionId }
  // THE AUTHORITY TO WRITE THE PARENT, ASKED FIRST (durability lens N1): the
  // parent's lease fences every document the merge creates on it (overlay
  // segments, DiagramDoc copies, registry inboxes) until its claim, and a
  // refusal here — before the snapshot's versions row exists — is the
  // honest "wrote: nothing" the route answers.
  const parentScope = openBootstrapScope(parentWorkspace, { kind: 'forker', workspace: parentWorkspace })
  try {
    const [draftCaughtUp, parentCaughtUp] = await Promise.all([
      awaitStaticProjection(pool, draftKey, durability.projectionWaitMs),
      awaitStaticProjection(pool, parentWorkspace, durability.projectionWaitMs),
    ])
    if (!draftCaughtUp || !parentCaughtUp) {
      parentScope.retire()
      return { ok: false, blocked: DEEP_DRAFT_NOT_CAUGHT_UP_MESSAGE }
    }

    const { base, ours, theirs } = await materializeDeepDraftModels(repo, pool, sides)
    const diff = diffModels(base, ours, theirs)
    // Again, now that every document the merge reads is loaded. One it
    // is the first to read short would lack the draft's edits, or delete the parent's.
    await openMergedDocuments(repo, parentRootUrl, ours, theirs, diff.changes)
    const loadedIncomplete = await incompleteForMerge(parentWorkspace, draftId)
    if (loadedIncomplete) {
      parentScope.retire()
      return loadedIncomplete
    }
    const { blocked, appliedChanges } = resolveConflicts(diff, resolutions)
    if (blocked) {
      parentScope.retire()
      return { ok: false, conflicts: blocked }
    }

    const lostWhileReading = owners.lost()
    if (lostWhileReading) throw new WriteAuthorityLostError(lostWhileReading)
    const snapshotId = await ensureMergeSnapshot(pool, { landscapeId, draftId, parentVersionId, draftLabel },
      durability.requestSnapshot ?? requestParentSnapshot)
    if (!snapshotId) {
      parentScope.retire()
      return { ok: false, blocked: DEEP_DRAFT_SNAPSHOT_REFUSED_MESSAGE }
    }
    const lostDuringSnapshot = owners.lost()
    if (lostDuringSnapshot) {
      throw new WriteAuthorityLostError(lostDuringSnapshot,
        'the snapshot of the live model taken for this merge, which the next attempt re-uses; no change of the draft was merged')
    }

    await applyChangesetDurably(repo, parentRootUrl, theirs, ours, appliedChanges, {
      beforeChange: whileOwned(owners),
      ...durability,
      workspace: durability.workspace ?? `${landscapeId}/${parentVersionId}`,
      claim: durability.claim ?? { workspace: parentWorkspace, rootUrl: parentRootUrl, scope: parentScope },
    })
    await pool.query(
      `UPDATE versions SET status = 'merged'
        WHERE id = $1 AND landscape_id = $2 AND kind = 'draft' AND status = 'active'`,
      [draftId, landscapeId],
    )
    return { ok: true, versionId: snapshotId }
  } catch (err) {
    parentScope.retire()
    throw err
  }
}
