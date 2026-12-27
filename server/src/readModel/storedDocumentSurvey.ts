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
 * The state of stored documents, read one at a time straight from
 * their rows, without a Repo and without writing anything. What the check
 * before an upgrade, the unblock command and `fsck` have in common.
 */

import { isAside, judgeStoredRows } from './arrivalWatermark.js'
import { DurableDecodeError, durableHeadsDecoder, type InspectedDocument, type StoredRow } from './durableHeadsDecoder.js'
import type { DocumentRole, IncidentTrace, OpenIncident } from './incompleteDocumentStore.js'
import { goneSince, type DocumentVerdict } from './incompleteDocumentVerdict.js'
import type { Queryable } from './types.js'

export type { StoredRow }

export interface DocumentSurvey {
  documentId: string
  /** Content rows, those set aside not included. */
  rows: number
  verdict: DocumentVerdict
  /** Null when the strict decode was enough, or when no decode is possible. */
  seen: InspectedDocument | null
  /** Its heads, when it is whole. */
  heads: readonly string[] | null
  /** What an incident is to keep of it. */
  trace: IncidentTrace
  /** Seen by an earlier reading and no longer stored. */
  gone: string[]
}

export async function readStoredRows(db: Queryable, documentId: string): Promise<StoredRow[]> {
  const { rows } = await db.query<{ key: string; data: Uint8Array }>(
    `SELECT key, data FROM automerge_storage
     WHERE split_part(key, '/', 1) = $1 AND split_part(key, '/', 2) IN ('snapshot', 'incremental', 'unreadable')
     ORDER BY (split_part(key, '/', 2) <> 'snapshot'), key`,
    [documentId],
  )
  return rows
}

/** Throws when the decoder gave no answer (out of memory, a crash): nothing is
 * then known of the document. */
export async function surveyStoredDocument(documentId: string, stored: readonly StoredRow[], open: OpenIncident | null = null): Promise<DocumentSurvey> {
  // An empty row counts as one set aside, as in `prepareDocumentWatermarkProofs`.
  const chunks = stored.filter(({ key, data }) => data.byteLength > 0 && !isAside(key))
  const aside = stored.filter((row) => !chunks.includes(row))
  const strict = await durableHeadsDecoder.decode(documentId, chunks.map(({ data }) => data)).catch((error: unknown) => {
    if (error instanceof DurableDecodeError) return null
    throw error
  })
  if (strict && !aside.length && !open) {
    return { documentId, rows: chunks.length, verdict: { kind: 'complete', resolves: false }, seen: null, heads: strict,
      trace: { missing: [], orphans: [], heads: strict, unreadable: [] }, gone: [] }
  }
  const { verdict, seen, trace } = await judgeStoredRows(documentId, chunks, aside, open, strict !== null)
  const held = new Set(seen?.held)
  return { documentId, rows: chunks.length, verdict, seen, trace, heads: verdict.kind === 'complete' ? strict : null, gone: seen ? goneSince({ holds: (hash) => held.has(hash) }, open) : [] }
}

/** By its own fields: what a document that lost changes still says it is. */
export function roleByFields(fields: readonly string[]): DocumentRole {
  const has = (name: string) => fields.includes(name)
  if (has('modelMetaUrl') || has('modelUrl')) return 'root'
  if (has('objectShardUrls') || has('connectionShardUrls')) return 'model-meta'
  if (has('objects') || has('connections') || has('decisionRecords')) return 'shard'
  if (has('diagrams')) return 'registry'
  if (has('objectIds') || has('layouts')) return 'diagram'
  return 'unknown'
}
