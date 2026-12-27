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

import type { WorkspaceKey } from './projector.js'
import type { OverlayCollection } from './overlayHistoryProtocol.js'
// The OTHER two takers of `overlay-rotation:*` live in this file, and they take
// it at TRANSACTION scope while `staticDeltaProjector`'s three take it at
// SESSION scope. Different scope, same key, and the key is what makes them
// exclude each other — so it comes from the same function, never a
// hand-written string.
import { overlayRotationLockHash, overlayRotationLockKey } from './overlayRotationLock.js'
import type { Queryable } from './types.js'

export type OverlayBatchStatus =
  | 'forwarding'
  | 'forwarding_conflict'
  | 'projected'
  | 'forwarded'
  | 'conflict'

export interface OverlayBatchStatusRow {
  batchId: string
  status: OverlayBatchStatus
  documentId: string
  updatedAt: string
}

export interface OverlayConflictInput {
  entityId: string
  conflictPaths: string[]
  baseValue: unknown
  historicalValue: unknown
  currentValue: unknown
  forwardedValue: unknown
}

export interface OverlayEntityBase {
  existed: boolean
  data: Record<string, unknown> | undefined
}

const overlayEntityTable = (collection: OverlayCollection) => collection === 'object'
  ? 'ro_objects'
  : 'ro_connections'

/** Capture the immutable value underneath a sparse overlay entry before its
 * first projection. Storage is proportional to edited entities, never to the
 * full static baseline. */
export async function captureOverlayEntityBases(
  db: Queryable,
  key: WorkspaceKey,
  collection: OverlayCollection,
  documentId: string,
  entityIds: readonly string[],
): Promise<void> {
  const ids = [...new Set(entityIds.filter(Boolean))]
  if (!ids.length) return
  const table = overlayEntityTable(collection)
  await db.query(
    `INSERT INTO read_model_overlay_entity_bases (
       landscape_id, version_id, collection, document_id, entity_id, data, existed
     )
     SELECT $1, $2, $3, $4, entity.id, current.data, current.id IS NOT NULL
     FROM unnest($5::text[]) AS entity(id)
     LEFT JOIN ${table} current
       ON current.landscape_id = $1
      AND current.version_id = $2
      AND current.id = entity.id
     ON CONFLICT (landscape_id, version_id, collection, document_id, entity_id)
     DO NOTHING`,
    [key.landscapeId, key.versionId, collection, documentId, ids],
  )
}

export async function overlayEntityBases(
  db: Queryable,
  key: WorkspaceKey,
  collection: OverlayCollection,
  documentId: string,
  entityIds: readonly string[],
): Promise<Map<string, OverlayEntityBase>> {
  const ids = [...new Set(entityIds.filter(Boolean))]
  if (!ids.length) return new Map()
  const { rows } = await db.query<{
    entity_id: string
    data: Record<string, unknown> | null
    existed: boolean
  }>(
    `SELECT entity_id, data, existed
     FROM read_model_overlay_entity_bases
     WHERE landscape_id = $1 AND version_id = $2 AND collection = $3
       AND document_id = $4 AND entity_id = ANY($5::text[])`,
    [key.landscapeId, key.versionId, collection, documentId, ids],
  )
  return new Map(rows.map((row) => [row.entity_id, {
    existed: row.existed,
    data: row.existed ? row.data ?? undefined : undefined,
  }]))
}

export const isTerminalOverlayBatchStatus = (status: OverlayBatchStatus) =>
  status === 'projected' || status === 'forwarded' || status === 'conflict'

/**
 * How long a retired overlay segment stays reachable for the GC.
 *
 * ONE constant shared by every user (the defaults here, and in
 * `staticDeltaProjector` the fold's retention refresh and
 * `publishAdmittedRotation`'s demotion of the previous head) — never an inline
 * `interval '30 days'` literal. `forwardHistoricalOverlay`
 * merges an offline client's edits against the retired segment as its
 * three-way base, so a window that disagrees with itself turns "your offline
 * edits were merged" into "your offline edits were dropped".
 */
export const OVERLAY_RETENTION_DAYS = 30

/**
 * Release the retention pin on a rotation child that will never be published.
 *
 * `read_model_overlay_segments.retain_until IS NULL` means RETAINED, not
 * expired — `gc.ts` names it as a reachability root explicitly, because the
 * current head and a freshly rotated child both carry NULL and both must
 * survive the sweep. That is correct while a rotation is in flight. It stops
 * being correct the moment the rotation is marked `superseded`: nothing in the
 * tree ever DELETEs a `read_model_overlay_segments` row, so the abandoned
 * child's segment row is a root that can never expire.
 *
 * Reachable WITHOUT a crash: `recoverAdmittedOverlayRotations` supersedes every
 * admitted rotation whose version is no longer `active`, which is what merging
 * or discarding a Draft does.
 *
 * SCOPE: this does NOT, on its own, make the child collectable. While the workspace still has its
 * `read_model_static_workspaces` row, `gc.ts` marks a static workspace's
 * documents from `automerge_document_workspace UNION
 * read_model_static_documents` — unconditionally, with no retention predicate —
 * and the abandoned child has a row in both by the time it can be superseded.
 * The segment row is ONE of three roots. Releasing it matters after a demotion,
 * when the static branch no longer applies and this root is the one that would
 * otherwise never expire; before that it is necessary and not sufficient.
 *
 * `NOT is_current` is the safety, not a filter: a rotation superseded by a
 * LATER one that already promoted this same document must never have its pin
 * released. `COALESCE` is the other half — a second call cannot shorten a
 * window that is already running.
 */
export function releaseSupersededOverlaySegment(
  db: Queryable,
  key: WorkspaceKey,
  collection: OverlayCollection,
  documentId: string,
  retentionDays = OVERLAY_RETENTION_DAYS,
): Promise<unknown> {
  return db.query(
    `UPDATE read_model_overlay_segments
        SET retired_at = COALESCE(retired_at, now()),
            retain_until = COALESCE(retain_until, now() + ($5::int * interval '1 day'))
      WHERE landscape_id = $1 AND version_id = $2 AND collection = $3
        AND document_id = $4 AND NOT is_current`,
    [key.landscapeId, key.versionId, collection, documentId, retentionDays],
  )
}

export async function synchronizeOverlaySegments(
  db: Queryable,
  key: WorkspaceKey,
  collection: OverlayCollection,
  orderedUrls: readonly string[],
  currentUrl: string | undefined,
  retentionDays = OVERLAY_RETENTION_DAYS,
): Promise<void> {
  // ModelMeta projection can run as a consequence of flushing a server-owned
  // overlay rotation. Serialize both paths on the same advisory key so the
  // projector cannot demote/promote rows while the rotation transaction is
  // publishing its admitted head. Without this lock, two transactions can
  // each try to promote a different row and trip the partial unique index that
  // guarantees a single current segment per workspace/collection.
  const rotationLockKey = overlayRotationLockKey(key.landscapeId, key.versionId, collection)
  await db.query(
    `SELECT pg_advisory_xact_lock(${overlayRotationLockHash()})`,
    [rotationLockKey],
  )
  const documentIdOf = (url: string) => url.replace(/^automerge:/, '').split('?')[0]
  const currentId = currentUrl ? documentIdOf(currentUrl) : undefined
  await db.query(
    `UPDATE read_model_overlay_segments
     SET is_current = false,
         retired_at = COALESCE(retired_at, now()),
         retain_until = COALESCE(retain_until, now() + ($4::int * interval '1 day'))
     WHERE landscape_id = $1 AND version_id = $2 AND collection = $3
       AND is_current`,
    [key.landscapeId, key.versionId, collection, retentionDays],
  )
  if (orderedUrls.length) {
    // Overlay history is intentionally retained for offline clients, so a
    // long-lived enterprise workspace can have hundreds or thousands of
    // segments. Keep ModelMeta projection O(1) database round trips: a
    // per-segment INSERT loop would serialize every history row over the
    // network and stall failover convergence for seconds.
    const segments = orderedUrls.map((url) => ({ documentId: documentIdOf(url), url }))
    await db.query(
      `INSERT INTO read_model_overlay_segments (
         landscape_id, version_id, collection, document_id, segment_url, is_current,
         retired_at, retain_until
       )
       SELECT $2, $3, $4, segment."documentId", segment.url, false,
         now(), now() + ($5::int * interval '1 day')
       FROM jsonb_to_recordset($1::jsonb) AS segment("documentId" text, url text)
       ON CONFLICT (landscape_id, version_id, collection, document_id) DO UPDATE SET
         segment_url = EXCLUDED.segment_url,
         is_current = false,
         retired_at = COALESCE(read_model_overlay_segments.retired_at, now()),
         retain_until = COALESCE(read_model_overlay_segments.retain_until,
           now() + ($5::int * interval '1 day'))`,
      [JSON.stringify(segments), key.landscapeId, key.versionId, collection, retentionDays],
    )
  }
  if (currentId) {
    await db.query(
      `UPDATE read_model_overlay_segments
       SET is_current = true, retired_at = NULL, retain_until = NULL
       WHERE landscape_id = $1 AND version_id = $2 AND collection = $3
         AND document_id = $4`,
      [key.landscapeId, key.versionId, collection, currentId],
    )
  }
}

/** Promote only the current overlay pointer. The admitted-rotation protocol
 * already persisted the child and immutable history row before ModelMeta was
 * published, so a pointer-only projection must not re-upsert the complete
 * retained history. */
export async function synchronizeOverlayHead(
  db: Queryable,
  key: WorkspaceKey,
  collection: OverlayCollection,
  currentUrl: string | undefined,
  retentionDays = OVERLAY_RETENTION_DAYS,
): Promise<void> {
  const rotationLockKey = overlayRotationLockKey(key.landscapeId, key.versionId, collection)
  await db.query(
    `SELECT pg_advisory_xact_lock(${overlayRotationLockHash()})`,
    [rotationLockKey],
  )
  const currentId = currentUrl
    ? currentUrl.replace(/^automerge:/, '').split('?')[0]
    : undefined
  await db.query(
    `UPDATE read_model_overlay_segments
     SET is_current = false,
         retired_at = COALESCE(retired_at, now()),
         retain_until = COALESCE(retain_until, now() + ($5::int * interval '1 day'))
     WHERE landscape_id = $1 AND version_id = $2 AND collection = $3
       AND is_current AND ($4::text IS NULL OR document_id <> $4)`,
    [key.landscapeId, key.versionId, collection, currentId ?? null, retentionDays],
  )
  if (!currentId || !currentUrl) return
  await db.query(
    `INSERT INTO read_model_overlay_segments (
       landscape_id, version_id, collection, document_id, segment_url,
       is_current, retired_at, retain_until
     ) VALUES ($1, $2, $3, $4, $5, true, NULL, NULL)
     ON CONFLICT (landscape_id, version_id, collection, document_id) DO UPDATE SET
       segment_url = EXCLUDED.segment_url,
       is_current = true,
       retired_at = NULL,
       retain_until = NULL`,
    [key.landscapeId, key.versionId, collection, currentId, currentUrl],
  )
}

export function recordOverlaySegmentProjection(
  db: Queryable,
  key: WorkspaceKey,
  collection: OverlayCollection,
  documentId: string,
  sourceRevision: number,
  snapshot: Record<string, unknown>,
): Promise<unknown> {
  return db.query(
    `INSERT INTO read_model_overlay_segments (
       landscape_id, version_id, collection, document_id, segment_url,
       last_projected_revision, last_projected_snapshot
     ) VALUES ($1, $2, $3, $4, 'automerge:' || $4, $5, $6::jsonb)
     ON CONFLICT (landscape_id, version_id, collection, document_id) DO UPDATE SET
       last_projected_revision = GREATEST(
         read_model_overlay_segments.last_projected_revision,
         EXCLUDED.last_projected_revision
       ),
       last_projected_snapshot = CASE
         WHEN EXCLUDED.last_projected_revision >= read_model_overlay_segments.last_projected_revision
         THEN EXCLUDED.last_projected_snapshot
         ELSE read_model_overlay_segments.last_projected_snapshot END`,
    [key.landscapeId, key.versionId, collection, documentId, sourceRevision, JSON.stringify(snapshot)],
  )
}

/**
 * A retired segment, as a late write on it is forwarded:
 * `served`, what the segment serves (its last direct projection), and `base`,
 * the merge base of the late write — what was already carried into the
 * current head. The base is the snapshot until a forward settles a newer one
 * ({@link settleOverlaySegmentForwardBase}), or the candidate a forward
 * recorded once it is PROMOTABLE at `sourceRevision` (every batch it covered
 * terminal: its write landed though its own acknowledgement was lost — the
 * pass's first ledger transaction then promotes it); a projection at a later
 * revision (the segment current again, or projected directly) supersedes
 * both. Under either, entity by entity, the bases the model-epoch forwarder and
 * the clear repair recorded (`epochBases`, {@link recordEpochForwardEntityBases}). Undefined:
 * the segment has no row.
 *
 * Two values, not one: merged against the snapshot, a SECOND late write on a
 * head carried the first one's fields again, and brought back a value the
 * user had reverted in the current head. Served from the advanced base, a value forwarded as a
 * conflict the current value WON would be served over it (the field-merge rule).
 */
export async function overlaySegmentForwardBase(
  db: Queryable,
  key: WorkspaceKey,
  collection: OverlayCollection,
  documentId: string,
  sourceRevision: number,
): Promise<{
  served: Record<string, unknown>; base: Record<string, unknown>; epochBases: Record<string, unknown>
} | undefined> {
  const { rows } = await db.query<{
    last_projected_snapshot: Record<string, unknown>
    forward_base: Record<string, unknown> | null
    epoch_forward_bases: Record<string, unknown> | null
  }>(
    `SELECT last_projected_snapshot,
            CASE WHEN ${PROMOTABLE_CANDIDATE('$5::bigint')}
                 THEN forward_base_candidate
                 WHEN forward_base_snapshot IS NOT NULL
                  AND forward_base_revision >= last_projected_revision
                 THEN forward_base_snapshot END AS forward_base,
            epoch_forward_bases
     FROM read_model_overlay_segments
     WHERE landscape_id = $1 AND version_id = $2 AND collection = $3 AND document_id = $4`,
    [key.landscapeId, key.versionId, collection, documentId, sourceRevision],
  )
  const row = rows[0]
  if (!row) return undefined
  const epochBases = row.epoch_forward_bases ?? {}
  return {
    served: row.last_projected_snapshot,
    base: { ...epochBases, ...(row.forward_base ?? row.last_projected_snapshot) },
    epochBases,
  }
}

/**
 * the segment row's candidate may become its base at `revision`
 * (SQL over a row of `read_model_overlay_segments`). The PROOF is the
 * candidate's own batch — the pass id its forward minted
 * (`forwardPassBatchId`), written into the head in the same change as its
 * values and ledgered nowhere — with a terminal row: only the pass of a head
 * declaring it (that head, or the one a rotation forwarded it into) inserts
 * one. Checked on the candidate's own id, neither inferred from a later
 * pass's pending ones (a protocol-v1 head takes a per-revision `legacy-` id)
 * nor taken from the late write's ids (an EARLIER forward's write can make
 * them terminal without carrying what this candidate claims): architect
 * lens, two reviews.
 */
const PROMOTABLE_CANDIDATE = (revision: string) => `(forward_base_candidate IS NOT NULL
  AND cardinality(forward_base_candidate_batch_ids) > 0
  AND forward_base_candidate_revision <= ${revision}
  AND forward_base_candidate_revision >= forward_base_revision
  AND forward_base_candidate_revision >= last_projected_revision
  AND NOT EXISTS (
    SELECT 1 FROM unnest(forward_base_candidate_batch_ids) AS covered(batch_id)
     WHERE NOT EXISTS (
       SELECT 1 FROM read_model_overlay_batch_acks AS acks
        WHERE acks.landscape_id = read_model_overlay_segments.landscape_id
          AND acks.version_id = read_model_overlay_segments.version_id
          AND acks.batch_id = covered.batch_id
          AND acks.status IN ('projected', 'forwarded', 'conflict'))))`

/** The base `overlaySegmentForwardBase` answers, as SQL over the row as it
 * is (an UPDATE's SET reads the row before the update), once a promotable
 * candidate has been promoted. */
const CURRENT_FORWARD_BASE = `COALESCE(
  CASE WHEN forward_base_snapshot IS NOT NULL AND forward_base_revision >= last_projected_revision
       THEN forward_base_snapshot END,
  last_projected_snapshot)`

/**
 * the retired-head merge-base fix, in the forward's LEDGER transaction, before the current head is
 * written: the base the forward will have reached once it is acknowledged
 * (`carried`: the entities of the segment at `sourceRevision` it merges, the
 * tombstoned ones left out), and the batches it carries (`batchIds`). Not a
 * base yet: it is promoted once those batches are terminal (see
 * `PROMOTABLE_CANDIDATE`). Recorded rather than recomputed then, because the
 * acknowledgement may come from a LATER pass (this one's was lost after its
 * flush), whose snapshot can hold a value written into the head with no batch
 * id — an AI write's (`ai/core/modelOps.ts`) — that no forward ever carried:
 * folded into the base from there, no later write could carry it.
 *
 * ENTITY BY ENTITY over the current base (jsonb `||`): a key `carried` lacks
 * keeps its base value. The historical forward considers only values present
 * (a degenerate peer can republish a retired head EMPTY), so a base replaced
 * by such a snapshot would read every entity of the next healthy write as a
 * creation — a whole-entity conflict against an entity the head holds. Never
 * moves back. A segment with no row is left without one.
 */
export function recordOverlaySegmentForwardCandidate(
  db: Queryable,
  key: WorkspaceKey,
  collection: OverlayCollection,
  documentId: string,
  sourceRevision: number,
  carried: Record<string, unknown>,
  batchIds: readonly string[],
): Promise<unknown> {
  return db.query(
    `UPDATE read_model_overlay_segments
        SET forward_base_candidate = ${CURRENT_FORWARD_BASE} || $6::jsonb,
            forward_base_candidate_revision = $5,
            forward_base_candidate_batch_ids = $7::text[]
      WHERE landscape_id = $1 AND version_id = $2 AND collection = $3 AND document_id = $4
        AND forward_base_candidate_revision <= $5 AND forward_base_revision <= $5`,
    [key.landscapeId, key.versionId, collection, documentId, sourceRevision, JSON.stringify(carried), [...new Set(batchIds)]],
  )
}

/**
 * advance a retired segment's merge base, in the transaction that
 * acknowledges its pass at `sourceRevision` — never apart from it: an advance
 * committed before the forward is durable loses it on a crash, and an
 * acknowledgement committed without the advance leaves the next late write
 * merging its whole delta against the old base, which brings back a value the
 * user reverted in the current head.
 *
 * `carried` given (the pass that forwarded, after its flush): the base
 * becomes the current base `||` `carried`, and a candidate at or below
 * `sourceRevision` is consumed. `carried` null (a pass that found every batch
 * the head declares settled, or a forward's first ledger transaction): the
 * CANDIDATE an earlier forward recorded is promoted if it is promotable
 * (`PROMOTABLE_CANDIDATE`: its batches terminal), never this pass's snapshot
 * (see {@link recordOverlaySegmentForwardCandidate}); one not promotable
 * stays, until the next forward of this segment overwrites it.
 */
export function settleOverlaySegmentForwardBase(
  db: Queryable,
  key: WorkspaceKey,
  collection: OverlayCollection,
  documentId: string,
  sourceRevision: number,
  carried: Record<string, unknown> | null,
): Promise<unknown> {
  if (carried) {
    return db.query(
      `UPDATE read_model_overlay_segments
          SET forward_base_snapshot = ${CURRENT_FORWARD_BASE} || $6::jsonb,
              forward_base_revision = $5,
              forward_base_candidate = CASE WHEN forward_base_candidate_revision <= $5
                                            THEN NULL ELSE forward_base_candidate END,
              forward_base_candidate_batch_ids = CASE WHEN forward_base_candidate_revision <= $5
                                                      THEN '{}'::text[] ELSE forward_base_candidate_batch_ids END
        WHERE landscape_id = $1 AND version_id = $2 AND collection = $3 AND document_id = $4
          AND forward_base_revision <= $5`,
      [key.landscapeId, key.versionId, collection, documentId, sourceRevision, JSON.stringify(carried)],
    )
  }
  return db.query(
    `UPDATE read_model_overlay_segments
        SET forward_base_snapshot = forward_base_candidate,
            forward_base_revision = forward_base_candidate_revision,
            forward_base_candidate = NULL,
            forward_base_candidate_batch_ids = '{}'::text[]
      WHERE landscape_id = $1 AND version_id = $2 AND collection = $3 AND document_id = $4
        AND ${PROMOTABLE_CANDIDATE('$5::bigint')}`,
    [key.landscapeId, key.versionId, collection, documentId, sourceRevision],
  )
}

/**
 * The merge base of entities the model-epoch forwarder is about to
 * copy into a segment that does not hold them (`copy-served`): `served`, the
 * value the current epoch serves for each, which the late fields are then
 * written over. Without it, a segment retired before its own pass projected
 * the write has no base for the entity, and against a next head that holds it
 * too the pass saw two unrelated creations: one whole-entity `$` conflict the
 * current value won, dropping a late field nobody else had touched ("the next head wins"
 * speaks of the SAME field).
 *
 * In a column of its own, UNDER the segment's base entity by entity, and tied
 * to no revision: a pass of the segment that sampled it before the write can
 * commit after this, and its snapshot, which lacks the entity, must not
 * retire the entity's base. A snapshot or a forward that holds the entity
 * supersedes it. A segment with no row is left without one.
 *
 * The clear repair (`staticClearRepair.ts`) copies an entity the same way and
 * records its base here too.
 */
export function recordEpochForwardEntityBases(
  db: Queryable,
  key: WorkspaceKey,
  collection: OverlayCollection,
  documentId: string,
  served: Record<string, unknown>,
): Promise<unknown> {
  return db.query(
    `UPDATE read_model_overlay_segments
        SET epoch_forward_bases = COALESCE(epoch_forward_bases, '{}'::jsonb) || $5::jsonb
      WHERE landscape_id = $1 AND version_id = $2 AND collection = $3 AND document_id = $4`,
    [key.landscapeId, key.versionId, collection, documentId, JSON.stringify(served)],
  )
}

/**
 * The last PROJECTED snapshot of each listed segment — the in-memory baseline
 * the static projector restores (`objectSegments` / `connectionSegments`).
 *
 * A row at `last_projected_revision = 0` with the `'{}'` snapshot is NOT
 * returned. `last_projected_snapshot` is `NOT NULL DEFAULT '{}'`,
 * and three bookkeeping writers insert rows without one: the rotation's child
 * row, `synchronizeOverlayHead` and `synchronizeOverlaySegments`. Read back,
 * such a row claims "projected, and EMPTY" for a segment nobody projected.
 * Measured on a stack: the retired CONNECTION head
 * of a workspace promoted to the static plane got exactly that row from
 * `synchronizeOverlayHead` (the ModelMeta pass the OBJECT rotation triggers
 * runs before the connection head rotates) and was restored as `{}` while
 * its document held 3 connections. Leaving it out makes it a HOLE, which
 * the projector fills from the document itself (`materialiseOverlaySegments`). A segment genuinely
 * recorded empty at revision 0 is re-read once from its document, at the cost
 * of one resolution, and gets the same `{}` back.
 */
export async function overlaySegmentSnapshots(
  db: Queryable,
  key: WorkspaceKey,
  collection: OverlayCollection,
  documentIds: readonly string[],
): Promise<Map<string, Record<string, unknown>>> {
  if (!documentIds.length) return new Map()
  const { rows } = await db.query<{
    document_id: string
    last_projected_snapshot: Record<string, unknown> | null
  }>(
    `SELECT document_id, last_projected_snapshot
     FROM read_model_overlay_segments
     WHERE landscape_id = $1 AND version_id = $2 AND collection = $3
       AND document_id = ANY($4::text[])
       AND last_projected_snapshot IS NOT NULL
       AND NOT (last_projected_revision = 0 AND last_projected_snapshot = '{}'::jsonb)`,
    [key.landscapeId, key.versionId, collection, [...new Set(documentIds)]],
  )
  return new Map(rows.map((row) => [row.document_id, row.last_projected_snapshot ?? {}]))
}

export async function overlayDocumentProjectionCheckpoint(
  db: Queryable,
  key: WorkspaceKey,
  documentId: string,
): Promise<{ revision: number; projectedRevision: number }> {
  const { rows } = await db.query<{ revision: string | number; projected_revision: string | number }>(
    `SELECT revision, projected_revision FROM read_model_static_document_queue
     WHERE landscape_id = $1 AND version_id = $2 AND document_id = $3`,
    [key.landscapeId, key.versionId, documentId],
  )
  return {
    revision: Number(rows[0]?.revision ?? 0),
    projectedRevision: Number(rows[0]?.projected_revision ?? 0),
  }
}

export function acknowledgeOverlayBatches(
  db: Queryable,
  key: WorkspaceKey,
  collection: OverlayCollection,
  documentId: string,
  batchIds: readonly string[],
  status: OverlayBatchStatus,
  sourceRevision: number,
  projectedGeneration: number,
): Promise<unknown> {
  if (!batchIds.length) return Promise.resolve()
  return db.query(
    `INSERT INTO read_model_overlay_batch_acks (
       landscape_id, version_id, batch_id, document_id, collection, status,
       source_revision, projected_generation, updated_at
     ) SELECT $1, $2, batch_id, $3, $4, $5, $6, $7, now()
       FROM unnest($8::text[]) AS batch_id
     ON CONFLICT (landscape_id, version_id, batch_id) DO UPDATE SET
       document_id = EXCLUDED.document_id,
       collection = EXCLUDED.collection,
       status = CASE
         WHEN read_model_overlay_batch_acks.status = 'conflict' THEN 'conflict'
        WHEN read_model_overlay_batch_acks.status = 'forwarding'
          AND EXCLUDED.status = 'projected' THEN 'forwarded'
        WHEN read_model_overlay_batch_acks.status = 'forwarding_conflict'
          AND EXCLUDED.status = 'projected' THEN 'conflict'
        WHEN read_model_overlay_batch_acks.status IN ('projected', 'forwarded')
          AND EXCLUDED.status IN ('forwarding', 'forwarding_conflict')
          THEN read_model_overlay_batch_acks.status
         ELSE EXCLUDED.status END,
       source_revision = GREATEST(read_model_overlay_batch_acks.source_revision, EXCLUDED.source_revision),
       projected_generation = GREATEST(
         read_model_overlay_batch_acks.projected_generation,
         EXCLUDED.projected_generation
       ),
       updated_at = now()`,
    [
      key.landscapeId, key.versionId, documentId, collection, status,
      sourceRevision, projectedGeneration, [...new Set(batchIds)],
    ],
  )
}

export async function overlayBatchStatuses(
  db: Queryable,
  key: WorkspaceKey,
  batchIds: readonly string[],
): Promise<OverlayBatchStatusRow[]> {
  if (!batchIds.length) return []
  const { rows } = await db.query<{
    batch_id: string
    status: OverlayBatchStatus
    document_id: string
    updated_at: Date | string
  }>(
    `SELECT batch_id, status, document_id, updated_at
     FROM read_model_overlay_batch_acks
     WHERE landscape_id = $1 AND version_id = $2 AND batch_id = ANY($3::text[])`,
    [key.landscapeId, key.versionId, [...new Set(batchIds)]],
  )
  return rows.map((row) => ({
    batchId: row.batch_id,
    status: row.status,
    documentId: row.document_id,
    updatedAt: new Date(row.updated_at).toISOString(),
  }))
}

/**
 * the retired-head merge-base fix (fresh architect lens, B1): a protocol-v1 head declares no batch
 * id, so each historical pass takes `legacy-<kind>-<doc>-<revision>` and
 * ledgers it `forwarding` before it writes the head. A pass that exits
 * between the two (a rotation of the current head, a fence, a crash) is
 * rerun at a LATER revision, under another id: the earlier one was never
 * written, nothing would ever settle it, and a `forwarding` row keeps the
 * head it names out of the baseline compaction and the reaper for good.
 * The same happens when a later writer of that head declares ids (mixed
 * writers, B1b): no pass is v1 any more, and the dead pass's id is never
 * declared.
 *
 * EXACT, by primary key: a pass records its legacy id, when it has one, in
 * its candidate (`forward_base_candidate_batch_ids`, with its pass id) in
 * the SAME ledger transaction that ledgers it. Called in the ledger
 * transaction of EVERY merging pass of the head, before that pass records
 * its own candidate over it: the legacy ids of the candidate about to be
 * REPLACED that are still in flight are dropped, never `currentLegacyId`
 * (the pass's own, ledgered by a previous round of the same pass). So each
 * pass releases the one before it, whatever its protocol, and no scan of the
 * ack table — never pruned, one row per client flush — is needed (no index
 * either: coordinator, decision A of 12/12/2026). Safe to drop: this pass
 * merges the head's whole snapshot, which subsumes theirs, and nobody polls
 * them (the client never persisted them, so neither the batch status route
 * nor the durability witness is ever asked for one). One whose write did
 * land is inserted again, `projected`, by the pass of the head that declares
 * it in its `forwardedBatchIds`. A legacy row stuck BEFORE this change is
 * named by no candidate and stays. Same revision guard as the candidate's record.
 */
export async function releaseSupersededLegacyBatches(
  db: Queryable,
  key: WorkspaceKey,
  collection: OverlayCollection,
  documentId: string,
  sourceRevision: number,
  currentLegacyId: string | null,
): Promise<void> {
  const prefix = `legacy-${collection}-${documentId}-`
  await db.query(
    `DELETE FROM read_model_overlay_batch_acks AS acks
      USING read_model_overlay_segments AS segment
      WHERE segment.landscape_id = $1 AND segment.version_id = $2
        AND segment.collection = $3 AND segment.document_id = $4
        AND segment.forward_base_candidate_revision <= $5
        AND acks.landscape_id = $1 AND acks.version_id = $2
        AND acks.batch_id = ANY(segment.forward_base_candidate_batch_ids)
        AND left(acks.batch_id, length($6::text)) = $6::text
        AND acks.batch_id IS DISTINCT FROM $7::text
        AND acks.status IN ('forwarding', 'forwarding_conflict')`,
    [key.landscapeId, key.versionId, collection, documentId, sourceRevision, prefix, currentLegacyId],
  )
}

/**
 * The merge base of a retired segment, read under the row locks of
 * the transaction that would acknowledge its pass at `sourceRevision` without
 * forwarding anything — or undefined when there is a doubt, and the pass must
 * take the ordinary forward:
 *  - the segment was never projected (its `'{}'` is a column default, not a
 *    base), or a forward left a candidate base, promotable or not: it may
 *    prove a write that landed, and the forward promotes or replaces it;
 *  - the queue row is absent, or no longer at the revision the pass sampled
 *    (caution: a newer save stays owed either way);
 *  - one of `batchIds` already has a row: a pass may have died after its
 *    ledger, and the forward ends that row.
 *
 * Segment, then queue: the order of every acknowledgement. `atRevision`: the
 * base is recorded at this revision already, nothing is left to write.
 */
export async function lockedBaseOfNothingToForward(
  tx: Queryable,
  key: WorkspaceKey,
  collection: OverlayCollection,
  documentId: string,
  sourceRevision: number,
  batchIds: readonly string[],
): Promise<{ base: Record<string, unknown>; atRevision: boolean } | undefined> {
  const segment = await tx.query<{ usable: boolean; at_revision: boolean }>(
    `SELECT last_projected_revision > 0 AND forward_base_candidate IS NULL AS usable,
            forward_base_revision >= $5::bigint AS at_revision
       FROM read_model_overlay_segments
      WHERE landscape_id = $1 AND version_id = $2 AND collection = $3 AND document_id = $4
      FOR UPDATE`,
    [key.landscapeId, key.versionId, collection, documentId, sourceRevision],
  )
  if (!segment.rows[0]?.usable) return undefined
  const queue = await tx.query<{ revision: string }>(
    `SELECT revision::text AS revision FROM read_model_static_document_queue
      WHERE landscape_id = $1 AND version_id = $2 AND document_id = $3
      FOR UPDATE`,
    [key.landscapeId, key.versionId, documentId],
  )
  if (!queue.rows[0] || Number(queue.rows[0].revision) !== sourceRevision) return undefined
  if ((await overlayBatchStatuses(tx, key, batchIds)).length) return undefined
  const base = (await overlaySegmentForwardBase(tx, key, collection, documentId, sourceRevision))?.base
  return base && { base, atRevision: segment.rows[0].at_revision }
}

export async function pendingOverlayBatchIds(
  db: Queryable,
  key: WorkspaceKey,
  batchIds: readonly string[],
): Promise<string[]> {
  const statuses = new Map((await overlayBatchStatuses(db, key, batchIds)).map((row) => [row.batchId, row.status]))
  return [...new Set(batchIds)].filter((batchId) => {
    const status = statuses.get(batchId)
    return !status || !isTerminalOverlayBatchStatus(status)
  })
}

export async function recordOverlayConflicts(
  db: Queryable,
  key: WorkspaceKey,
  collection: OverlayCollection,
  historicalDocumentId: string,
  currentDocumentId: string,
  batchIds: readonly string[],
  conflicts: readonly OverlayConflictInput[],
): Promise<void> {
  for (const conflict of conflicts) {
    await db.query(
      `INSERT INTO read_model_overlay_conflicts (
         landscape_id, version_id, collection, entity_id,
         historical_document_id, current_document_id, batch_ids, conflict_paths,
         base_value, historical_value, current_value, forwarded_value
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10::jsonb, $11::jsonb, $12::jsonb)
       ON CONFLICT (landscape_id, version_id, collection, entity_id,
         historical_document_id, current_document_id) WHERE status = 'open'
       DO UPDATE SET
         batch_ids = ARRAY(SELECT DISTINCT unnest(read_model_overlay_conflicts.batch_ids || EXCLUDED.batch_ids)),
         conflict_paths = ARRAY(SELECT DISTINCT unnest(read_model_overlay_conflicts.conflict_paths || EXCLUDED.conflict_paths)),
         historical_value = EXCLUDED.historical_value,
         current_value = EXCLUDED.current_value,
         forwarded_value = EXCLUDED.forwarded_value`,
      [
        key.landscapeId, key.versionId, collection, conflict.entityId,
        historicalDocumentId, currentDocumentId, [...new Set(batchIds)], conflict.conflictPaths,
        JSON.stringify(conflict.baseValue ?? null), JSON.stringify(conflict.historicalValue ?? null),
        JSON.stringify(conflict.currentValue ?? null), JSON.stringify(conflict.forwardedValue ?? null),
      ],
    )
  }
}
