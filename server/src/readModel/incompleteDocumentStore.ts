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
 * The incidents of incomplete stored documents, read and written
 * around a durable proof (`arrivalWatermark.ts`). The table is a memory, not
 * the judge: a document is refused for what its rows hold, and the table adds
 * what an earlier reading saw lost and what an administrator accepted.
 *
 * Writes are ordered by the proof's `watermarkPost`: an older proof that
 * arrives late neither reopens nor closes what a newer one settled.
 */

import type { DocumentIncident, StoredDocumentState } from './incompleteDocumentVerdict.js'
import type { WorkspaceKey } from './projector.js'
import type { Queryable } from './types.js'

export type DocumentRole = 'root' | 'model-meta' | 'registry' | 'shard' | 'diagram' | 'unknown'
export type IncidentState = 'blocking' | 'accepted' | 'observed'

/** Whose documents a proof reads, and whether it refuses the workspace for
 * them. Without it (the static plane) an incomplete document is `observed`,
 * in the workspace that claims it. */
export interface ProofContext {
  key: WorkspaceKey
  roleOf: (documentId: string) => DocumentRole
}

export interface OpenIncident extends DocumentIncident {
  id: string
  documentId: string
  state: IncidentState
  unreadable: readonly string[]
  /** When it was accepted, as text: which acceptance a proof judged. */
  acceptedAt: string | null
}

/** What an incident keeps of a reading. */
export type IncidentTrace = Pick<StoredDocumentState, 'missing' | 'orphans' | 'heads' | 'unreadable'>

type IncidentRow = {
  id: string
  document_id: string
  state: IncidentState
  missing: string[]
  orphans: string[]
  heads: string[]
  unreadable: string[]
  accepted_at: string | null
  accepted_missing: string[]
  accepted_orphans: string[]
  accepted_heads: string[]
  accepted_unreadable: string[]
}

/** A failed read fails the proof: without it an accepted document could not
 * be told from a refused one, nor a hidden loss from a whole document. */
export async function loadOpenIncidents(db: Queryable, documentIds: readonly string[]): Promise<Map<string, OpenIncident>> {
  const { rows } = await db.query<IncidentRow>(
    `SELECT id::text AS id, document_id, state, missing, orphans, heads, unreadable, accepted_at::text AS accepted_at,
       accepted_missing, accepted_orphans, accepted_heads, accepted_unreadable
     FROM read_model_incomplete_documents WHERE document_id = ANY($1::text[]) AND resolved_at IS NULL`,
    [documentIds],
  )
  return new Map(rows.map((row) => [row.document_id, {
    id: row.id, documentId: row.document_id, state: row.state,
    missing: row.missing, orphans: row.orphans, heads: row.heads, unreadable: row.unreadable,
    acceptedAt: row.accepted_at,
    accepted: row.accepted_at !== null
      ? { missing: row.accepted_missing, orphans: row.accepted_orphans, heads: row.accepted_heads, unreadable: row.accepted_unreadable }
      : null,
  }]))
}

const union = (a: string, b: string) => `ARRAY(SELECT DISTINCT unnest(${a} || ${b}) ORDER BY 1)`

/** The document is incomplete, seen by the proof of `watermarkPost`. */
export async function recordIncomplete(db: Queryable, input: {
  documentId: string
  context: ProofContext | undefined
  state: IncidentState
  seen: IncidentTrace
  /** The incident the verdict was given with. Accepted since, by a command
   * that ran during this proof, it is left as that command wrote it. */
  judged: OpenIncident | null
  /** Changes named only now, behind an accepted one: accepted with it. */
  alsoAccepted?: readonly string[]
  watermarkPost: string
}): Promise<void> {
  const { documentId, context, state, seen, judged, alsoAccepted = [], watermarkPost } = input
  await db.query(
    `INSERT INTO read_model_incomplete_documents AS incident
       (landscape_id, version_id, document_id, role, state, missing, orphans, heads, unreadable, observed_watermark)
     SELECT owner.landscape_id, owner.version_id, $1, $2, $3, $4::text[], $5::text[], $6::text[], $7::text[], $8::bigint
     FROM ${context ? '(SELECT $11::text AS landscape_id, $12::text AS version_id) AS owner'
    : '(SELECT landscape_id, version_id FROM automerge_document_workspace WHERE document_id = $1) AS owner'}
     WHERE NOT EXISTS (SELECT 1 FROM read_model_incomplete_documents AS later
       WHERE later.document_id = $1 AND later.observed_watermark > $8::bigint)
     ON CONFLICT (document_id) WHERE resolved_at IS NULL DO UPDATE SET
       role = CASE WHEN EXCLUDED.role = 'unknown' THEN incident.role ELSE EXCLUDED.role END,
       state = EXCLUDED.state,
       missing = ${union('incident.missing', 'EXCLUDED.missing')},
       orphans = ${union('incident.orphans', 'EXCLUDED.orphans')},
       heads = ${union('incident.heads', 'EXCLUDED.heads')},
       unreadable = ${union('incident.unreadable', 'EXCLUDED.unreadable')},
       accepted_missing = ${union('incident.accepted_missing', '$9::text[]')},
       observed_watermark = EXCLUDED.observed_watermark,
       last_seen_at = now()
     WHERE incident.observed_watermark <= EXCLUDED.observed_watermark
       AND incident.accepted_at IS NOT DISTINCT FROM $10::timestamptz`,
    [documentId, context?.roleOf(documentId) ?? 'unknown', state, seen.missing, seen.orphans, seen.heads, seen.unreadable,
      watermarkPost, alsoAccepted, judged?.acceptedAt ?? null,
      ...(context ? [context.key.landscapeId, context.key.versionId] : [])],
  )
}

/** An administrator accepts what is lost of a document, as it was just read. In
 * the caller's transaction. A fresh `watermarkPost` orders it after every proof
 * already running. */
export async function acceptIncident(db: Queryable, input: {
  documentId: string
  key: WorkspaceKey
  role: DocumentRole
  missing: readonly string[]
  orphans: readonly string[]
  heads: readonly string[]
  unreadable: readonly string[]
  digest: string
  acceptedBy: string
  watermarkPost: string
}): Promise<void> {
  await db.query(
    `INSERT INTO read_model_incomplete_documents AS incident
       (landscape_id, version_id, document_id, role, state, missing, orphans, heads, unreadable, observed_watermark,
        accepted_at, accepted_by, accepted_digest, accepted_missing, accepted_orphans, accepted_heads, accepted_unreadable)
     VALUES ($1, $2, $3, $4, 'accepted', $5::text[], $6::text[], $7::text[], $8::text[], $9::bigint,
        now(), $10, $11, $5::text[], $6::text[], $7::text[], $8::text[])
     ON CONFLICT (document_id) WHERE resolved_at IS NULL DO UPDATE SET
       role = EXCLUDED.role, state = 'accepted',
       missing = ${union('incident.missing', 'EXCLUDED.missing')},
       orphans = ${union('incident.orphans', 'EXCLUDED.orphans')},
       heads = ${union('incident.heads', 'EXCLUDED.heads')},
       unreadable = ${union('incident.unreadable', 'EXCLUDED.unreadable')},
       observed_watermark = GREATEST(incident.observed_watermark, EXCLUDED.observed_watermark),
       last_seen_at = now(), accepted_at = now(),
       accepted_by = EXCLUDED.accepted_by, accepted_digest = EXCLUDED.accepted_digest,
       accepted_missing = EXCLUDED.accepted_missing, accepted_orphans = EXCLUDED.accepted_orphans,
       accepted_heads = EXCLUDED.accepted_heads, accepted_unreadable = EXCLUDED.accepted_unreadable`,
    [input.key.landscapeId, input.key.versionId, input.documentId, input.role, input.missing, input.orphans, input.heads,
      input.unreadable, input.watermarkPost, input.acceptedBy, input.digest],
  )
}

/** The workspace was rebuilt from `documentIds`, all of them proven or
 * accepted: an incident of a document it no longer lists refuses nothing. */
export async function releaseUnlistedIncidents(db: Queryable, key: WorkspaceKey, documentIds: readonly string[], watermarkPost: string): Promise<void> {
  await db.query(
    `UPDATE read_model_incomplete_documents SET state = 'observed'
     WHERE landscape_id = $1 AND version_id = $2 AND state = 'blocking' AND resolved_at IS NULL
       AND NOT (document_id = ANY($3::text[])) AND observed_watermark < $4::bigint`,
    [key.landscapeId, key.versionId, documentIds, watermarkPost],
  )
}

/** Everything the incident saw lost is held again. Only for the incident as it
 * was judged: another proof may have seen more since. */
export async function resolveIncident(db: Queryable, incident: OpenIncident, watermarkPost: string): Promise<boolean> {
  const { rows } = await db.query<{ id: string }>(
    `UPDATE read_model_incomplete_documents
     SET resolved_at = now(), last_seen_at = now(), observed_watermark = $2::bigint
     WHERE id = $1::bigint AND resolved_at IS NULL AND observed_watermark <= $2::bigint
       AND missing = $3::text[] AND orphans = $4::text[] AND heads = $5::text[] AND unreadable = $6::text[]
     RETURNING id::text AS id`,
    [incident.id, watermarkPost, incident.missing, incident.orphans, incident.heads, incident.unreadable],
  )
  return rows.length > 0
}
