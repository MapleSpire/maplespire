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
 * the deep-draft merge — the three-way review and merge of a DEEP draft of a summary
 * workspace (its asynchronous copy with the draft flag, the summary version copy).
 *
 * THE BASE. A deep draft names no per-document heads (its documents are
 * copies written by value, or chunk for chunk, or forked lazily), so the
 * Automerge base of the ordinary draft does not exist. What does exist is
 * this: at its publication the draft's `ro_*` rows ARE its parent's at the
 * copy's request. So the draft's static projector captures, before
 * its own FIRST write of an entity, the value that write replaces
 * (`captureSparseDraftEntityBases`, the self-capture arm): that value is the
 * entity's merge base, and the captured set is the set of entities the
 * draft's edits touched. The inline collections with no row (groups, domains,
 * tags) take their base from `baseInline`, the source ModelMeta at the
 * request, which the publication writes into the manifest.
 *
 *   base   = the draft's own captured value (the parent at the request)
 *   ours   = the parent's row now; groups/domains/tags from its ModelMeta now
 *   theirs = the draft's row now; groups/domains/tags from its ModelMeta now
 *
 * Only the ids the draft captured enter the diff — `diffModels` iterates the
 * union of partial maps, exactly as the sparse draft's does — so the cost is
 * the draft's change set, never the 100 000-object baseline.
 *
 * ROWS LAG AUTOMERGE, so both workspaces are first brought up to date with
 * what is durably SAVED when the merge starts (`awaitStaticProjection`): an
 * edit Marie or Paul saved before the merge began is in the diff; one saved
 * after it is concurrent with the merge, as for any merge.
 *
 * THE SNAPSHOT before the merge writes is the parent's own asynchronous copy
 * (`ensureMergeSnapshot`): its cut — the parent's durable state at that
 * instant — is taken, durably, before the first write into the parent, and the
 * copy job publishes it afterwards. Its id is recorded on the draft first, so
 * a merge retried after a crash finds the snapshot of the state BEFORE its
 * first attempt rather than taking one of a half-merged parent.
 */

import { isValidAutomergeUrl } from '@automerge/automerge-repo'
import type { SealedRepo } from '../rbac/sealedRepo.js'
import type { Queryable } from '../readModel/types.js'
import type { WorkspaceKey } from '../readModel/projector.js'
import { findReadyDocument } from '../automergeRepoCompat.js'
import { withMetaUrlView } from '../modelMetaUrls.js'
import type { FullModel } from './materialize.js'
import { currentEntities, emptyModel, fullDiagram, type SparseEntityKind } from './sparse.js'
import { isDeepStaticDraftManifest, type DeepDraftManifest } from './manifest.js'
import { VERSION_COPY_FAILED_STATUS } from '../readModel/versionCopyRequest.js'

type Json = Record<string, unknown>

/** How long a merge waits for the two workspaces' saved revisions to be
 * projected before it refuses (retryable). A bound on a WAIT, not on work: the
 * projector keeps going; the user is told to retry. */
export const DEEP_DRAFT_PROJECTION_WAIT_MS = 30_000

export const DEEP_DRAFT_NOT_CAUGHT_UP_MESSAGE =
  'The draft or the live model is still being indexed; try the merge again in a moment.'

export const DEEP_DRAFT_NOT_READY_MESSAGE =
  'This deep draft is still being prepared; it can be merged once it is ready.'

export const DEEP_DRAFT_SNAPSHOT_REFUSED_MESSAGE =
  'The live model could not be snapshotted before the merge (it is no longer a summary workspace that can be copied); nothing was merged.'

/**
 * Wait until every revision of `key` SAVED when this is called has been
 * projected (`read_model_static_document_queue`, whose revision the storage
 * adapter bumps in the transaction that writes the chunk). Revisions saved
 * afterwards are not waited for — a parent being edited would otherwise never
 * be "caught up". False when the bound passed first.
 */
export async function awaitStaticProjection(
  db: Queryable,
  key: WorkspaceKey,
  timeoutMs = DEEP_DRAFT_PROJECTION_WAIT_MS,
  pollMs = 100,
): Promise<boolean> {
  const { rows } = await db.query<{ document_id: string; revision: string }>(
    `SELECT document_id, revision::text AS revision FROM read_model_static_document_queue
      WHERE landscape_id = $1 AND version_id = $2 AND revision > projected_revision`,
    [key.landscapeId, key.versionId],
  )
  if (!rows.length) return true
  const ids = rows.map((row) => row.document_id)
  const revisions = rows.map((row) => row.revision)
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const { rows: owed } = await db.query<{ document_id: string }>(
      `SELECT queue.document_id
         FROM unnest($3::text[], $4::bigint[]) AS target(document_id, revision)
         JOIN read_model_static_document_queue queue
           ON queue.landscape_id = $1 AND queue.version_id = $2 AND queue.document_id = target.document_id
        WHERE queue.projected_revision < target.revision`,
      [key.landscapeId, key.versionId, ids, revisions],
    )
    if (!owed.length) return true
    if (Date.now() >= deadline) return false
    await new Promise((resolve) => setTimeout(resolve, pollMs))
  }
}

const ENTITY_COLLECTIONS: ReadonlyArray<{
  kind: Exclude<SparseEntityKind, 'group' | 'diagram'>
  table: string
  field: 'objects' | 'connections' | 'decisionRecords'
}> = [
  { kind: 'object', table: 'ro_objects', field: 'objects' },
  { kind: 'connection', table: 'ro_connections', field: 'connections' },
  { kind: 'decision_record', table: 'ro_decision_records', field: 'decisionRecords' },
]

interface Captured { existed: boolean; data: Json | null }

async function capturedOf(db: Queryable, landscapeId: string, draftId: string): Promise<Map<string, Map<string, Captured>>> {
  const { rows } = await db.query<{ entity_kind: string; entity_id: string; existed: boolean; data: Json | null }>(
    `SELECT entity_kind, entity_id, existed, data FROM draft_sparse_base_entities
      WHERE landscape_id = $1 AND draft_version_id = $2`,
    [landscapeId, draftId],
  )
  const out = new Map<string, Map<string, Captured>>()
  for (const row of rows) {
    let byId = out.get(row.entity_kind)
    if (!byId) out.set(row.entity_kind, byId = new Map())
    byId.set(row.entity_id, { existed: row.existed, data: row.data })
  }
  return out
}

interface InlineLike { groups?: Json; domains?: Json; tagSnapshots?: Json }

async function inlineOf(repo: SealedRepo, rootUrl: string): Promise<InlineLike> {
  if (!isValidAutomergeUrl(rootUrl)) throw new Error(`deep draft: invalid root url ${rootUrl}`)
  const root = (await findReadyDocument<{ modelMetaUrl?: string }>(repo, rootUrl)).doc()
  const metaUrl = root?.modelMetaUrl
  if (!metaUrl || !isValidAutomergeUrl(metaUrl)) throw new Error(`deep draft: root ${rootUrl} names no ModelMeta`)
  const meta = (await findReadyDocument<Json>(repo, metaUrl)).doc()
  if (!meta) throw new Error(`deep draft: ModelMeta ${metaUrl} unavailable`)
  return JSON.parse(JSON.stringify(withMetaUrlView(meta))) as InlineLike
}

export interface DeepDraftSides {
  landscapeId: string
  draftId: string
  draftRootUrl: string
  parentVersionId: string
  parentRootUrl: string
  manifest: DeepDraftManifest
}

/** The three partial models of a deep draft's diff (see the module header). */
export async function materializeDeepDraftModels(
  repo: SealedRepo,
  db: Queryable,
  sides: DeepDraftSides,
): Promise<{ base: FullModel; ours: FullModel; theirs: FullModel }> {
  const { landscapeId, draftId, parentVersionId, manifest } = sides
  if (!manifest.baseInline) throw new Error('deep draft: no baseInline (the caller refuses such a draft first)')
  const draft: WorkspaceKey = { landscapeId, versionId: draftId }
  const parent: WorkspaceKey = { landscapeId, versionId: parentVersionId }
  const base = emptyModel()
  const ours = emptyModel()
  const theirs = emptyModel()
  const captured = await capturedOf(db, landscapeId, draftId)

  for (const { kind, table, field } of ENTITY_COLLECTIONS) {
    const byId = captured.get(kind) ?? new Map<string, Captured>()
    const ids = [...byId.keys()]
    const [mine, live] = await Promise.all([
      currentEntities(db, draft, table, ids),
      currentEntities(db, parent, table, ids),
    ])
    for (const [id, cap] of byId) {
      if (cap.existed && cap.data) base[field][id] = cap.data
      const t = mine.get(id)
      if (t !== undefined) theirs[field][id] = t
      const o = live.get(id)
      if (o !== undefined) ours[field][id] = o
    }
  }

  const diagrams = captured.get('diagram') ?? new Map<string, Captured>()
  const diagramIds = [...diagrams.keys()]
  const [mineDiagrams, liveDiagrams] = await Promise.all([
    currentEntities(db, draft, 'ro_diagrams', diagramIds),
    currentEntities(db, parent, 'ro_diagrams', diagramIds),
  ])
  for (const [id, cap] of diagrams) {
    const b = cap.existed && cap.data ? fullDiagram(id, cap.data) : undefined
    if (b) base.diagrams[id] = b
    const t = fullDiagram(id, mineDiagrams.get(id))
    if (t) theirs.diagrams[id] = t
    const o = fullDiagram(id, liveDiagrams.get(id))
    if (o) ours.diagrams[id] = o
  }

  const [draftInline, parentInline] = await Promise.all([
    inlineOf(repo, sides.draftRootUrl),
    inlineOf(repo, sides.parentRootUrl),
  ])
  base.groups = { ...manifest.baseInline.groups }
  base.domains = { ...manifest.baseInline.domains }
  base.tagSnapshots = { ...manifest.baseInline.tagSnapshots }
  ours.groups = parentInline.groups ?? {}
  ours.domains = parentInline.domains ?? {}
  ours.tagSnapshots = parentInline.tagSnapshots ?? {}
  theirs.groups = draftInline.groups ?? {}
  theirs.domains = draftInline.domains ?? {}
  theirs.tagSnapshots = draftInline.tagSnapshots ?? {}
  return { base, ours, theirs }
}

/** The snapshot request (`landscapes.ts`, `requestSummaryCopy`), injectable
 * for the tests that drive the merge without the HTTP module graph. */
export type SummarySnapshotRequest = (input: {
  landscapeId: string
  sourceVersionId: string
  label: string
  versionId: string
}) => Promise<{ id: string } | null>

const newSnapshotId = (): string => {
  const bytes = new Uint8Array(12)
  globalThis.crypto.getRandomValues(bytes)
  return Buffer.from(bytes).toString('base64url')
}

/**
 * THE SNAPSHOT BEFORE THE MERGE (see the module header). Returns the
 * snapshot's version id, or null when the parent is no longer a summary
 * workspace that can be copied (nothing was written; the merge refuses).
 *
 * The id is recorded on the draft (`base_manifest.mergeSnapshotVersionId`)
 * BEFORE the request, by a conditional UPDATE, so two merges of one draft and
 * a merge retried after a crash agree on ONE snapshot. A recorded id whose
 * version row does not exist (the crash fell between the record and the
 * request) is requested now, under that id.
 */
export async function ensureMergeSnapshot(
  db: Queryable,
  input: { landscapeId: string; draftId: string; parentVersionId: string; draftLabel: string },
  request: SummarySnapshotRequest,
): Promise<string | null> {
  const candidate = newSnapshotId()
  await db.query(
    `UPDATE versions
        SET base_manifest = base_manifest || jsonb_build_object('mergeSnapshotVersionId', $3::text)
      WHERE landscape_id = $1 AND id = $2 AND kind = 'draft' AND status = 'active'
        AND base_manifest->>'mode' = 'deep-static'
        AND NOT (base_manifest ? 'mergeSnapshotVersionId')`,
    [input.landscapeId, input.draftId, candidate],
  )
  const { rows } = await db.query<{ snapshot: string | null }>(
    `SELECT base_manifest->>'mergeSnapshotVersionId' AS snapshot FROM versions
      WHERE landscape_id = $1 AND id = $2 AND kind = 'draft'`,
    [input.landscapeId, input.draftId],
  )
  const snapshotId = rows[0]?.snapshot
  if (!snapshotId) throw new Error(`deep draft ${input.landscapeId}/${input.draftId}: no merge snapshot id recorded`)
  const existingStatus = async (): Promise<string | null> => (await db.query<{ status: string }>(
    'SELECT status FROM versions WHERE landscape_id = $1 AND id = $2',
    [input.landscapeId, snapshotId],
  )).rows[0]?.status ?? null
  const usable = (status: string): string | null =>
    // A snapshot whose copy FAILED will never open: the merge refuses rather
    // than write the parent behind a snapshot that does not exist.
    status === VERSION_COPY_FAILED_STATUS ? null : snapshotId
  const existing = await existingStatus()
  if (existing) return usable(existing)
  try {
    const requested = await request({
      landscapeId: input.landscapeId,
      sourceVersionId: input.parentVersionId,
      label: `Before merge: ${input.draftLabel}`,
      versionId: snapshotId,
    })
    return requested ? snapshotId : null
  } catch (error) {
    // Two processes past the existence check at once: the second INSERT of
    // the same id is a unique violation; the first one's snapshot serves.
    if ((error as { code?: string }).code !== '23505') throw error
    const raced = await existingStatus()
    if (!raced) throw error
    return usable(raced)
  }
}

/** Merges of one deep draft run one at a time in this process (the router
 * places a merge on the parent's owner). Two would each re-diff and re-apply
 * the same CRDT-idempotent changeset; serialising them keeps the second from
 * writing at all — it finds the draft merged. */
const draftMergeTails = new Map<string, Promise<unknown>>()

export async function withDraftMergeLock<T>(draftKey: string, work: () => Promise<T>): Promise<T> {
  const previous = draftMergeTails.get(draftKey) ?? Promise.resolve()
  const run = previous.then(() => work(), () => work())
  const tail = run.then(() => undefined, () => undefined)
  draftMergeTails.set(draftKey, tail)
  try {
    return await run
  } finally {
    if (draftMergeTails.get(draftKey) === tail) draftMergeTails.delete(draftKey)
  }
}

export { isDeepStaticDraftManifest }
