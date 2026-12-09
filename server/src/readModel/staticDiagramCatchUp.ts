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
 * the static diagram catch-up — THE PROMOTED-WORKSPACE DIAGRAMDOC CATCH-UP: every DiagramDoc of
 * a workspace promoted to the summary contract projected into its
 * `ro_diagrams.data`, once per promotion.
 *
 * THE DEFECT.
 * The ordinary projector writes `ro_diagrams.data` as the registry stub
 * (`syncDiagrams`); the promotion hands those rows to the static plane, which
 * merges a DiagramDoc over its row only on that document's next save. So a
 * diagram nobody edits after the promotion served no `layouts` in its
 * first-paint view, no `comments`/`flows`/`checkpoints` in its editor view,
 * and a sparse draft forked from it cloned a DiagramDoc WITHOUT its layouts
 * (`ensureSparseDraftDiagram` builds the clone from that row) — the draft's
 * copy of the diagram lost its layout. The static cold build read `differs`
 * on `ro_diagrams` for each such diagram.
 *
 * THE DESIGN, and why this one:
 *  - QUEUED, never on the takeover or recovery path: run by
 *    `maintenance/staticDiagramCatchUpQueue.ts` on the due-work queue, under
 *    the coordinator's advisory lock, on the cell that owns the workspace.
 *    Enrolling every DiagramDoc in `read_model_static_document_queue` at the
 *    promotion (the other way to get them projected) would put up to every
 *    diagram of the workspace on the static projector's durable recovery —
 *    the path a takeover runs — loading each document into the LIVE repo, one
 *    projection token and one `reset` per diagram, and capturing the stub as
 *    a sparse draft's base on the way.
 *  - BOUNDED MEMORY AND CRITICAL SECTION: one page of `ro_diagrams` rows at a
 *    time — at most {@link STATIC_DIAGRAM_CATCHUP_PAGE} ids and
 *    {@link STATIC_DIAGRAM_CATCHUP_MEMBER_BUDGET} members — the documents materialised from
 *    DURABLE storage by ephemeral repos a few at a time (`readStoredDocuments`,
 *    the cold build's reader, writes refused) — never the live repo.
 *  - ONE WRITER: each page goes to the static projector
 *    (`StaticDeltaProjector.catchUpDiagramDocs`), which writes it on the
 *    workspace's publication tail with the DiagramDoc pass's own row writer —
 *    serialised with every static writer, fenced, under the projection mutex.
 *    The critical section is one page.
 *  - SAFE AGAINST A CONCURRENT SAVE: each document's queue revision is read
 *    BEFORE the document, and the projector writes only if it has not moved
 *    (re-judged under the mutex); a save in between is left to its own pass.
 *  - RESUMABLE AND IDEMPOTENT: the cursor (`after_diagram_id`) moves in the
 *    page's own transaction; a row the merge would not change is not written.
 *    The completion is a row of `read_model_static_diagram_catchups`, which
 *    cascades with the static row: a demotion and a re-promotion owe a new pass.
 */

import type { StorageAdapterInterface } from '@automerge/automerge-repo'
import type { Pool } from 'pg'
import { documentContentChunkFilter } from '../documentContent.js'
import { metaDocumentIdOf } from './projectorService.js'
import { readOnlyStorage, readStoredDocuments } from './storedDocuments.js'
import type { StaticDiagramCatchUpBatch, StaticDiagramCatchUpEntry } from './staticDeltaProjector.js'
import type { WorkspaceKey } from './projector.js'
import type { Queryable } from './types.js'

/** DiagramDocs materialised per ephemeral repo. */
export const STATIC_DIAGRAM_CATCHUP_READ_BATCH = 16

/** `ro_diagrams` ids per page, at most — and per projector transaction. */
export const STATIC_DIAGRAM_CATCHUP_PAGE = 64

/** Diagram members per page, at most (see `memberBudget`). Measured: an
 * unbounded page of 64 diagrams held the tail and the projection mutex for up
 * to 7.9 s at 12 000 objects, past the 5 000 ms ceilings of the demotion and
 * the cold build's seal. */
export const STATIC_DIAGRAM_CATCHUP_MEMBER_BUDGET = 2_000

/** The static source a promotion writes (`PROMOTED_STATIC_SOURCE`), restated
 * here so this module does not import the promotion. */
const PROMOTED_SOURCE = 'promoted'

export type StaticDiagramCatchUpOutcome =
  /** Every page committed; the catch-up is recorded complete. */
  | 'completed'
  /** Already recorded complete for this promotion. */
  | 'already-complete'
  /** A page could not be applied here (not owned, not attached, mutex
   * yielded, plane lost): the cursor stays, the queue tries again. */
  | 'yielded'
  /** Not a promoted summary workspace. */
  | 'not-applicable'

export interface StaticDiagramCatchUpReport {
  workspace: WorkspaceKey
  outcome: StaticDiagramCatchUpOutcome
  reason: string | null
  pages: number
  diagrams: number
  written: number
  unchanged: number
  moved: number
  notLive: number
  unknownDocument: number
  unreadable: number
  /** Stored DiagramDocs that did not come back (retried, never passed). */
  failedReads: number
  durationMs: number
  /** The longest page, read + write (the projector transaction is inside). */
  maxPageMs: number
  peakRssBytes: number
}

export interface StaticDiagramCatchUpOptions {
  db: Pool
  storage: StorageAdapterInterface
  workspace: WorkspaceKey
  /** `StaticDeltaProjector.catchUpDiagramDocs`, bound. */
  apply: (
    workspace: WorkspaceKey,
    entries: readonly StaticDiagramCatchUpEntry[],
    progress: (tx: Queryable) => Promise<void>,
  ) => Promise<StaticDiagramCatchUpBatch>
  pageSize?: number
  /** Most diagram members (object, connection and group ids of the rows) one
   * page may carry; at least one row whatever its size. */
  memberBudget?: number
  /** `null` when the projector can take a page now, else why not
   * (`StaticDeltaProjector.catchUpReadiness`): asked before each page and
   * between storage batches, so a run yields without reading. */
  ready?: () => string | null
  resolveTimeoutMs?: number
  /** Test seam: called after a page's documents were read, before it is applied. */
  onPageRead?: (entries: readonly StaticDiagramCatchUpEntry[]) => Promise<void> | void
}

export async function runStaticDiagramCatchUp(options: StaticDiagramCatchUpOptions): Promise<StaticDiagramCatchUpReport> {
  const { db, workspace } = options
  const startedAt = Date.now()
  const pageSize = options.pageSize ?? STATIC_DIAGRAM_CATCHUP_PAGE
  const report: StaticDiagramCatchUpReport = {
    workspace, outcome: 'not-applicable', reason: null, pages: 0, diagrams: 0,
    written: 0, unchanged: 0, moved: 0, notLive: 0, unknownDocument: 0, unreadable: 0,
    failedReads: 0, durationMs: 0, maxPageMs: 0, peakRssBytes: process.memoryUsage().rss,
  }
  const finish = (outcome: StaticDiagramCatchUpOutcome, reason: string | null = null) => {
    report.outcome = outcome
    report.reason = reason
    report.durationMs = Date.now() - startedAt
    return report
  }
  const params = [workspace.landscapeId, workspace.versionId]
  // Enrolled once per promotion: the row cascades with the static row. An
  // INSERT racing a demotion's DELETE of that row fails its FK (23503) once
  // the demotion commits: not applicable, not a failure (locks review N3).
  const enrolled = await db.query<{ after_diagram_id: string | null; completed: boolean; failed: string[] }>(
    `WITH promoted AS (
       SELECT landscape_id, version_id FROM read_model_static_workspaces
        WHERE landscape_id = $1 AND version_id = $2 AND source = $3
     ), enrolled AS (
       INSERT INTO read_model_static_diagram_catchups (landscape_id, version_id)
       SELECT landscape_id, version_id FROM promoted
       ON CONFLICT (landscape_id, version_id) DO NOTHING
       RETURNING after_diagram_id, completed_at IS NOT NULL AS completed, failed_diagram_ids AS failed
     )
     SELECT after_diagram_id, completed, failed FROM enrolled
     UNION ALL
     SELECT catchup.after_diagram_id, catchup.completed_at IS NOT NULL, catchup.failed_diagram_ids
       FROM read_model_static_diagram_catchups catchup
       JOIN promoted USING (landscape_id, version_id)`,
    [...params, PROMOTED_SOURCE],
  ).catch((error: unknown) => {
    if ((error as { code?: string }).code === '23503') return null
    throw error
  })
  const state = enrolled?.rows[0]
  if (!state) return finish('not-applicable', 'not a promoted summary workspace')
  if (state.completed) return finish('already-complete')
  const storage = readOnlyStorage(options.storage)
  const memberBudget = options.memberBudget ?? STATIC_DIAGRAM_CATCHUP_MEMBER_BUDGET
  type Candidate = { id: string; doc_url: string | null; members: number }
  const arrayLength = (value: unknown) => (Array.isArray(value) ? value.length : 0)

  /**
   * One page: its documents read, the page trimmed to the membership budget,
   * the documents that are STORED but did not come back set aside as failed
   * reads (correctness review B2: never passed as absent), the rest applied
   * with `progress` in the page's transaction. Returns null when the page was
   * applied, else why the run must yield.
   */
  const runPage = async (
    candidates: readonly Candidate[],
    cursor: string | null,
  ): Promise<{ yielded: string } | { appliedThrough: string }> => {
    const pageStartedAt = Date.now()
    // First cut on the rows' own arrays, before anything is read.
    let rows = [...candidates]
    let members = 0
    for (let index = 0; index < rows.length; index += 1) {
      members += Number(rows[index]!.members)
      if (index > 0 && members > memberBudget) { rows = rows.slice(0, index); break }
    }
    const located = rows.flatMap((row) => {
      const documentId = metaDocumentIdOf(row.doc_url)
      return documentId ? [{ diagramId: row.id, documentId }] : []
    })
    // The revisions FIRST, then the documents: a save landing between the two
    // moves the revision, and the projector then leaves that document to its
    // own pass (`catchUpDiagramDocs`).
    const { rows: queue } = await db.query<{ document_id: string; revision: string }>(
      `SELECT document_id, revision::text AS revision FROM read_model_static_document_queue
        WHERE landscape_id = $1 AND version_id = $2 AND document_id = ANY($3::text[])`,
      [...params, located.map((entry) => entry.documentId)],
    )
    const revisions = new Map(queue.map((row) => [row.document_id, Number(row.revision)]))
    const docs = new Map<string, Record<string, unknown> | null>()
    for await (const { documentId, doc } of readStoredDocuments(
      storage, [...new Set(located.map((entry) => entry.documentId))], STATIC_DIAGRAM_CATCHUP_READ_BATCH, options.resolveTimeoutMs ?? 15_000,
    )) {
      docs.set(documentId, doc)
      // Between storage batches too (locks review N5): a stopping projector
      // must not wait for the rest of the page's reads.
      const stopping = options.ready?.() ?? null
      if (stopping) return { yielded: stopping }
    }
    // Second cut, on the DOCUMENTS' arrays too (locks review round 2): the
    // write follows the document, and a stale registry stub under-counts it.
    members = 0
    for (let index = 0; index < rows.length; index += 1) {
      const documentId = metaDocumentIdOf(rows[index]!.doc_url)
      const doc = documentId ? docs.get(documentId) ?? null : null
      const fromDoc = doc ? arrayLength(doc.objectIds) + arrayLength(doc.connectionIds) + arrayLength(doc.groupIds) : 0
      members += Math.max(Number(rows[index]!.members), fromDoc)
      if (index > 0 && members > memberBudget) { rows = rows.slice(0, index); break }
    }
    // A document that did not come back is ABSENT only when storage holds no
    // content chunk of it; one that IS stored is a FAILED read (a timeout, a
    // malformed chunk, a pool refusal): its row is not passed as caught up —
    // it is recorded in `failed_diagram_ids`, retried at the start of every
    // later run, and the catch-up is not recorded complete while any remains.
    // The other rows of the page go on (correctness review round 2: one
    // unreadable document must not stall the rest of the workspace).
    const missing = [...docs].filter(([, doc]) => doc === null).map(([documentId]) => documentId)
    const stored = missing.length ? new Set((await db.query<{ document_id: string }>(
      `SELECT DISTINCT split_part(key, '/', 1) AS document_id FROM automerge_storage
        WHERE split_part(key, '/', 1) = ANY($1::text[]) AND ${documentContentChunkFilter('key')}`,
      [missing],
    )).rows.map((row) => row.document_id)) : new Set<string>()
    const failedIds = rows.filter((row) => {
      const documentId = metaDocumentIdOf(row.doc_url)
      return documentId !== null && stored.has(documentId)
    }).map((row) => row.id)
    const failed = new Set(failedIds)
    const kept = new Set(rows.map((row) => row.id))
    const entries: StaticDiagramCatchUpEntry[] = located
      .filter((entry) => kept.has(entry.diagramId) && !failed.has(entry.diagramId))
      .map((entry) => ({
        ...entry,
        doc: docs.get(entry.documentId) ?? null,
        revision: revisions.get(entry.documentId) ?? null,
      }))
    const settledIds = rows.map((row) => row.id).filter((id) => !failed.has(id))
    const pageEnd = rows[rows.length - 1]!.id
    report.peakRssBytes = Math.max(report.peakRssBytes, process.memoryUsage().rss)
    await options.onPageRead?.(entries)
    // The cursor (scan pages only) and the failed set move in the page's own
    // transaction: settled ids leave the set, failed ones enter it.
    const batch = await options.apply(workspace, entries, async (tx) => {
      await tx.query(
        `UPDATE read_model_static_diagram_catchups
            SET after_diagram_id = COALESCE($3, after_diagram_id),
                diagrams_seen = diagrams_seen + $4,
                failed_diagram_ids = ARRAY(
                  SELECT DISTINCT id FROM unnest(failed_diagram_ids || $5::text[]) AS failed(id)
                   WHERE NOT (id = ANY($6::text[])) ORDER BY id),
                updated_at = now()
          WHERE landscape_id = $1 AND version_id = $2`,
        [...params, cursor === null ? null : pageEnd, rows.length, failedIds, settledIds],
      )
    })
    if (!batch.applied) return { yielded: batch.reason ?? 'not applied' }
    report.written += batch.written
    report.unchanged += batch.unchanged
    report.moved += batch.moved
    report.notLive += batch.notLive
    report.unknownDocument += batch.unknownDocument
    report.unreadable += batch.unreadable
    report.failedReads += failedIds.length
    report.pages += 1
    report.diagrams += rows.length
    report.maxPageMs = Math.max(report.maxPageMs, Date.now() - pageStartedAt)
    return { appliedThrough: pageEnd }
  }

  const candidateColumns = `id, data->>'docUrl' AS doc_url,
    (CASE WHEN jsonb_typeof(data->'objectIds') = 'array' THEN jsonb_array_length(data->'objectIds') ELSE 0 END
   + CASE WHEN jsonb_typeof(data->'connectionIds') = 'array' THEN jsonb_array_length(data->'connectionIds') ELSE 0 END
   + CASE WHEN jsonb_typeof(data->'groupIds') = 'array' THEN jsonb_array_length(data->'groupIds') ELSE 0 END) AS members`

  // 1 — the rows an earlier run could not read, retried first.
  let retry = [...(state.failed ?? [])].sort()
  while (retry.length) {
    const notReady = options.ready?.() ?? null
    if (notReady) return finish('yielded', notReady)
    const { rows: candidates } = await db.query<Candidate>(
      `SELECT ${candidateColumns} FROM ro_diagrams
        WHERE landscape_id = $1 AND version_id = $2 AND id = ANY($3::text[])
        ORDER BY id LIMIT $4`,
      [...params, retry, pageSize],
    )
    if (!candidates.length) {
      // Rows gone since (a deletion): nothing left to catch up for them.
      await db.query(
        `UPDATE read_model_static_diagram_catchups
            SET failed_diagram_ids = ARRAY(SELECT id FROM unnest(failed_diagram_ids) AS failed(id)
                                            WHERE NOT (id = ANY($3::text[])))
          WHERE landscape_id = $1 AND version_id = $2`,
        [...params, retry],
      )
      break
    }
    const outcome = await runPage(candidates, null)
    if ('yielded' in outcome) return finish('yielded', outcome.yielded)
    retry = retry.filter((id) => id > outcome.appliedThrough)
  }

  // 2 — the scan, from the durable cursor.
  let after = state.after_diagram_id ?? ''
  for (;;) {
    // Asked BEFORE a page is read (locks review N2, N5): a workspace the
    // projector cannot take, or a projector stopping, costs no storage read.
    const notReady = options.ready?.() ?? null
    if (notReady) return finish('yielded', notReady)
    // THE PAGE IS BOUNDED BY ITS MEMBERSHIP, not only by its ids: a
    // diagram's write is proportional to its members, and the page's
    // transaction holds the workspace's tail and the projection mutex
    //. Always at least one row.
    const { rows: candidates } = await db.query<Candidate>(
      `SELECT ${candidateColumns} FROM ro_diagrams
        WHERE landscape_id = $1 AND version_id = $2 AND id > $3
        ORDER BY id LIMIT $4`,
      [...params, after, pageSize],
    )
    if (!candidates.length) break
    const outcome = await runPage(candidates, after)
    if ('yielded' in outcome) return finish('yielded', outcome.yielded)
    after = outcome.appliedThrough
  }

  // 3 — complete only when no failed read remains.
  const durationMs = Date.now() - startedAt
  const { rows: closed } = await db.query<{ completed: boolean; failed: string[] }>(
    `UPDATE read_model_static_diagram_catchups
        SET completed_at = CASE WHEN cardinality(failed_diagram_ids) = 0 THEN now() ELSE NULL END,
            updated_at = now(), report = $3::jsonb
      WHERE landscape_id = $1 AND version_id = $2 AND completed_at IS NULL
      RETURNING completed_at IS NOT NULL AS completed, failed_diagram_ids AS failed`,
    [...params, JSON.stringify({ ...report, durationMs })],
  )
  // The row went with the static row (a demotion while this ran).
  if (!closed[0]) return finish('not-applicable', 'the static row went while the catch-up ran')
  if (!closed[0].completed) {
    report.durationMs = durationMs
    throw new StaticDiagramCatchUpIncompleteError(closed[0].failed)
  }
  return finish('completed')
}

/** Every row but `failed` caught up; those DiagramDocs are stored and could
 * not be read. Thrown so the queue counts it and retries later; the rows are
 * retried first by the next run. */
export class StaticDiagramCatchUpIncompleteError extends Error {
  constructor(readonly failedDiagramIds: readonly string[]) {
    super(`${failedDiagramIds.length} stored DiagramDoc(s) could not be read (diagrams ${failedDiagramIds.slice(0, 5).join(', ')}`
      + `${failedDiagramIds.length > 5 ? ', …' : ''}); every other row is caught up, these are retried by the next run`)
    this.name = 'StaticDiagramCatchUpIncompleteError'
  }
}

export function summarizeStaticDiagramCatchUp(report: StaticDiagramCatchUpReport): string {
  const where = `${report.workspace.landscapeId}/${report.workspace.versionId}`
  return `${where}: ${report.outcome}${report.reason ? ` (${report.reason})` : ''}; `
    + `${report.diagrams} diagram(s) in ${report.pages} page(s): written ${report.written}, unchanged ${report.unchanged}, `
    + `moved ${report.moved}, not live ${report.notLive}, unknown ${report.unknownDocument}, absent ${report.unreadable}, failed reads ${report.failedReads}; `
    + `${report.durationMs} ms (longest page ${report.maxPageMs} ms)`
}
