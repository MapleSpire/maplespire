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

import { randomUUID } from 'node:crypto'
import { isValidAutomergeUrl, type DocHandle, type DocumentId, type Repo } from '@automerge/automerge-repo'
import { findReadyDocument } from '../automergeRepoCompat.js'
import type { AutomergeResidencyLeases } from '../automergeResidency.js'
import type { BootstrapScope } from '../bootstrapScope.js'
import { applyChangesetDurably } from '../draft/applyMerge.js'
import type { FullModel } from '../draft/materialize.js'
import type { DraftChange } from '../draft/merge.js'
import { emptyModel } from '../draft/sparse.js'
import { withWriteLedger } from '../durableWrites.js'
import {
  createClaimedOverlaySegment,
  DEFAULT_SEGMENT_SIZE,
  publishOverlaySegment,
  writeOverlayEntities,
  type OverlayMetaLike,
} from '../overlaySegments.js'
import type { WorkspaceKey } from '../rbac/docScope.js'
import { registerStaticReadModelDocuments } from '../readModel/staticWorkspace.js'
import type { Queryable } from '../readModel/types.js'
import type { ImportPlan, PlanEntity } from './plan.js'

interface RootLike {
  modelUrl?: string
  modelMetaUrl?: string
  registrySummaryOnly?: boolean
}
interface MetaLike extends OverlayMetaLike {
  domains?: Record<string, unknown>
  tagSnapshots?: Record<string, unknown>
}

export type WriteStep = 'objects' | 'connections' | 'model' | 'diagrams'

export interface WriteImportArgs {
  repo: Repo
  db: Queryable
  workspace: WorkspaceKey
  rootUrl: string
  plan: ImportPlan
  jobId: string
  /** The job's bootstrap scope: every document the
   * import creates is minted through it and claimed before anything names it. */
  scope: BootstrapScope
  residency?: AutomergeResidencyLeases
  /** Asked before every PUBLICATION (a segment named in the ModelMeta, the
   * changeset that publishes diagram stubs). Throws when this run must stop:
   * the lease lapsed, the workspace moved to another cell, the version is gone. */
  checkpoint: () => Promise<void>
  onStep?: (step: WriteStep, done: number, total: number) => void
}

export interface WriteImportResult {
  mode: 'summary' | 'ordinary' | 'monolith'
  touchedDocumentIds: DocumentId[]
}

const byId = (entities: readonly PlanEntity[]): Record<string, unknown> =>
  Object.fromEntries(entities.map((entity) => [entity.id, entity]))

function chunks<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = []
  for (let start = 0; start < items.length; start += size) out.push(items.slice(start, start + size))
  return out
}

/** Rows of `ro_diagrams` among the plan's ids: the summary `ours`.
 * `SummaryInboxWriter.holds()` reads the declared inboxes on top of it — the
 * fold removes none — so a replay after the fold
 * creates no second DiagramDoc. */
async function projectedDiagrams(db: Queryable, workspace: WorkspaceKey, ids: string[]): Promise<FullModel['diagrams']> {
  if (!ids.length) return {}
  const { rows } = await db.query<{ id: string; data: Record<string, unknown> }>(
    `SELECT id, data FROM ro_diagrams WHERE landscape_id = $1 AND version_id = $2 AND id = ANY($3::text[])`,
    [workspace.landscapeId, workspace.versionId, ids],
  )
  return Object.fromEntries(rows.map((row) => [row.id, { id: row.id, meta: { ...row.data, id: row.id } }]))
}

/**
 * Write a frozen import plan into a workspace.
 *
 * Re-runnable: every id is the plan's, so a second run after a crash upserts
 * the same values, and a diagram already in the registry (ordinary) or in an
 * inbox / `ro_diagrams` (summary) is not created twice (`applyChangeset`'s
 * `registryHolds`).
 *
 * ORDER, the invariant of the design: nothing names a document before it is
 * durable and claimed.
 *  - SUMMARY objects/connections: each segment is born with its values and
 *    its batch (`createClaimedOverlaySegment`: create → flush → claim), named
 *    in the ModelMeta, the ModelMeta flushed, and only then allow-listed and
 *    enqueued for the static projector — segment by segment, the order of
 *    the draft merge (`applyMerge.ts`). `writeOverlayEntities` would publish
 *    an EMPTY segment first and register every segment after the final flush.
 *  - ORDINARY objects/connections: `writeOverlayEntities`, the path of the
 *    draft merge and the AI tools, which itself creates and publishes a
 *    segment per 32 entities. Chosen as the shipped ordinary path, not for a
 *    property of the head rotation (an earlier comment claimed one; the
 *    later check showed a head without a row is projected directly).
 *  - Groups, tags and diagrams: `applyChangesetDurably`, whose DiagramDocs,
 *    registry shards and inboxes are created, flushed and claimed before a
 *    stub, `root.shardUrls` or `registryInboxUrls` names them.
 * Objects and connections are written before the diagrams that name them.
 */
export async function writeImport(args: WriteImportArgs): Promise<WriteImportResult> {
  // No bound on the waits: a job, with its own lease and retries.
  return withWriteLedger(args.repo, (confirm) => writeImportNoted(args, confirm), null)
}

async function writeImportNoted(args: WriteImportArgs, confirm: () => Promise<void>): Promise<WriteImportResult> {
  const { repo, db, workspace, rootUrl, plan, jobId, scope } = args
  const claim = { workspace, rootUrl, scope }
  const leaseOwner = args.residency ? `model-import:${jobId}:${randomUUID()}` : null
  const retain = leaseOwner
    ? (handle: DocHandle<unknown>) => args.residency!.acquire(handle, leaseOwner, `${workspace.landscapeId}/${workspace.versionId}`)
    : undefined
  const touched = new Set<DocumentId>()
  try {
    const rootHandle = await findReadyDocument<RootLike>(repo, rootUrl)
    retain?.(rootHandle as DocHandle<unknown>)
    const root = rootHandle.doc()
    if (!root) throw new Error(`model import: root unavailable (${rootUrl})`)
    const sharded = !!root.modelMetaUrl && isValidAutomergeUrl(root.modelMetaUrl)
    const summary = sharded && root.registrySummaryOnly === true
    const mode: WriteImportResult['mode'] = summary ? 'summary' : sharded ? 'ordinary' : 'monolith'

    let meta: MetaLike | undefined
    if (sharded) {
      const metaHandle = await findReadyDocument<MetaLike>(repo, root.modelMetaUrl!)
      retain?.(metaHandle as DocHandle<unknown>)
      touched.add(metaHandle.documentId)
      for (const collection of ['objects', 'connections'] as const) {
        const entities = plan[collection]
        if (summary) {
          const parts = chunks(entities, DEFAULT_SEGMENT_SIZE)
          let done = 0
          args.onStep?.(collection, 0, entities.length)
          for (const part of parts) {
            const segment = await createClaimedOverlaySegment(repo, collection, retain, claim, {
              entities: byId(part),
              batchId: `model-import-${jobId}`,
            })
            touched.add(segment.documentId)
            // The order the draft merge ships (`applyMerge.ts`):
            // name the durable, claimed segment in the ModelMeta, flush the
            // ModelMeta, THEN allow-list and enqueue the segment, so its pass
            // is never owed before the ModelMeta names it (a
            // segment projected before it is named is
            // forwarded as a historical overlay, with no base). The two
            // passes are not ordered: the segment's waits for the ModelMeta's
            // (`deferUntilOrdered`, staticDeltaProjector.ts). Per segment, so the window between a segment's publication and its registration
            // stays one segment wide however large the import.
            await args.checkpoint()
            publishOverlaySegment(metaHandle, collection, segment.url)
            await confirm()
            const kind = collection === 'objects' ? 'object-overlay' : 'connection-overlay'
            await registerStaticReadModelDocuments(db, workspace, [{ documentId: String(segment.documentId), kind }])
            await db.query(
              `INSERT INTO read_model_static_document_queue (landscape_id, version_id, document_id, revision, projected_revision, enqueued_at)
               VALUES ($1, $2, $3, 1, 0, now())
               ON CONFLICT (landscape_id, version_id, document_id) DO NOTHING`,
              [workspace.landscapeId, workspace.versionId, String(segment.documentId)],
            )
            done += part.length
            args.onStep?.(collection, done, entities.length)
          }
        } else {
          args.onStep?.(collection, 0, entities.length)
          await args.checkpoint()
          const ids = await writeOverlayEntities(
            repo, metaHandle as unknown as DocHandle<OverlayMetaLike>, collection, byId(entities),
            undefined, retain, claim,
          )
          for (const id of ids) touched.add(id)
          args.onStep?.(collection, entities.length, entities.length)
        }
      }
      // Durable before any diagram names them.
      await confirm()
      meta = metaHandle.doc()
    }

    // Groups, tags (only those the workspace lacks: `importModel` keeps an
    // existing tag as it is) and diagrams, through the merge's writer.
    const theirs = emptyModel()
    const changes: DraftChange[] = []
    const knownTags = new Set(Object.keys(meta?.tagSnapshots ?? {}))
    if (!sharded) {
      for (const object of plan.objects) {
        theirs.objects[object.id] = object
        changes.push({ kind: 'created', collection: 'object', id: object.id, label: '' })
      }
      for (const connection of plan.connections) {
        theirs.connections[connection.id] = connection
        changes.push({ kind: 'created', collection: 'connection', id: connection.id, label: '' })
      }
    }
    for (const group of plan.groups) {
      theirs.groups[group.id] = group
      changes.push({ kind: 'created', collection: 'group', id: group.id, label: '' })
    }
    for (const tag of plan.tags) {
      if (knownTags.has(tag.tagId)) continue
      theirs.tagSnapshots[tag.tagId] = tag
      changes.push({ kind: 'created', collection: 'tag', id: tag.tagId, label: '' })
    }
    for (const diagram of plan.diagrams) {
      theirs.diagrams[diagram.id] = {
        id: diagram.id,
        meta: {
          id: diagram.id,
          name: diagram.name,
          type: diagram.type,
          objectIds: plan.diagramDocs[diagram.id]?.objectIds ?? diagram.objectIds,
          connectionIds: plan.diagramDocs[diagram.id]?.connectionIds ?? diagram.connectionIds,
          groupIds: diagram.groupIds,
          ...(diagram.parentObjectId !== undefined ? { parentObjectId: diagram.parentObjectId } : {}),
        },
      }
      changes.push({ kind: 'created', collection: 'diagram', id: diagram.id, label: '', diagramId: diagram.id })
    }
    const ours = emptyModel()
    if (summary) ours.diagrams = await projectedDiagrams(db, workspace, plan.diagrams.map((d) => d.id))
    args.onStep?.('diagrams', 0, plan.diagrams.length)
    await args.checkpoint()
    const written = await applyChangesetDurably(repo, rootUrl, theirs, ours, changes, {
      residency: args.residency,
      workspace: `${workspace.landscapeId}/${workspace.versionId}`,
      claim,
      diagramContent: (id) => plan.diagramDocs[id],
      confirmTimeoutMs: null,
    })
    await confirm()
    for (const id of written) touched.add(id)
    args.onStep?.('diagrams', plan.diagrams.length, plan.diagrams.length)
    return { mode, touchedDocumentIds: [...touched] }
  } finally {
    if (leaseOwner) args.residency!.releaseOwner(leaseOwner)
  }
}
