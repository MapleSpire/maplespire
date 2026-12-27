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
 * Which documents of a workspace are incomplete, for the operations
 * that would make the loss permanent: copying a document's content into
 * another one, or deciding from it that something else is not needed.
 *
 * Two sources. The open incidents: what the projector's proofs saw, accepted
 * or not. And what THIS process loaded short: the storage patch
 * (`patch-automerge-chunk-coverage.mjs`) marks a document at the load that
 * could not read it whole, and clears the mark at the next whole load.
 */

import * as Automerge from '@automerge/automerge'
import type { DocHandle } from '@automerge/automerge-repo'
import { captureArrivalWatermark, isAside, isSettledAside, noteSettledAside } from './arrivalWatermark.js'
import { loadOpenIncidents, recordIncomplete, resolveIncident, type DocumentRole, type IncidentState } from './incompleteDocumentStore.js'
import type { WorkspaceKey } from './projector.js'
import { readRowParts } from './storedDocumentState.mjs'
import { readStoredRows, surveyStoredDocument } from './storedDocumentSurvey.js'
import type { Queryable } from './types.js'

export function loadedShort(): Set<string> {
  const global = globalThis as unknown as Record<symbol, Set<string> | undefined>
  return (global[Symbol.for('maplespire.loadedShort')] ??= new Set())
}

/** For a guard that knows its documents: no claim is needed, and what this
 * operation loaded itself is seen. */
export const isLoadedShort = (url: string): boolean => loadedShort().has(url.slice('automerge:'.length))

/**
 * A document loaded short stays short in memory: nothing reads its rows again,
 * even once an operator or another process has put back what it lost. Rows
 * built from it then would lack what storage holds. So the readable parts of
 * its rows are merged in, before it is read. For a marked document only.
 */
export async function rereadStored(db: Queryable, handle: DocHandle<unknown>): Promise<void> {
  if (!loadedShort().has(handle.documentId)) return
  const rows = (await readStoredRows(db, handle.documentId)).filter(({ key }) => !isAside(key))
  const { doc } = readRowParts(rows)
  try {
    if (Automerge.hasHeads(handle.doc() as Automerge.Doc<unknown>, Automerge.getHeads(doc))) return
    handle.update((live) => Automerge.merge(live as Automerge.Doc<unknown>, doc as Automerge.Doc<unknown>))
  } finally { Automerge.free(doc) }
}

/** Storage is whole at `durable`. Is memory? Then the mark goes. */
export function settleLoadedShort(documentId: string, live: unknown, durable: readonly string[]): boolean {
  if (!loadedShort().has(documentId)) return true
  if (!live || !Automerge.hasHeads(live as Automerge.Doc<unknown>, [...durable])) return false
  loadedShort().delete(documentId)
  return true
}

/** Of these documents, those with rows set aside whose content is not back: no
 * incident says so when no projector has read them since. */
export async function withContentSetAside(db: Queryable, documentIds: readonly string[]): Promise<string[]> {
  if (!documentIds.length) return []
  const { rows } = await db.query<{ aside_key: string }>(
    `SELECT storage.key AS aside_key FROM unnest($1::text[]) AS documents(id)
     JOIN automerge_storage storage ON split_part(storage.key, '/', 1) = documents.id
     WHERE split_part(storage.key, '/', 2) = 'unreadable'`, [documentIds])
  const byDocument = new Map<string, string[]>()
  for (const { aside_key: key } of rows) {
    if (isSettledAside(key)) continue
    const documentId = key.split('/')[0]!
    byDocument.set(documentId, [...(byDocument.get(documentId) ?? []), key])
  }
  const incomplete: string[] = []
  for (const [documentId, keys] of byDocument) {
    const { verdict } = await surveyStoredDocument(documentId, await readStoredRows(db, documentId))
    if (verdict.kind === 'complete') keys.forEach(noteSettledAside)
    else incomplete.push(documentId)
  }
  return incomplete
}

export async function incompleteDocumentsOf(db: Queryable, key: WorkspaceKey): Promise<Set<string>> {
  const { rows } = await db.query<{ incomplete_id: string }>(
    `SELECT document_id AS incomplete_id FROM read_model_incomplete_documents
     WHERE landscape_id = $1 AND version_id = $2 AND resolved_at IS NULL`,
    [key.landscapeId, key.versionId],
  )
  const found = new Set(rows.map((row) => row.incomplete_id))
  const { rows: claimed } = await db.query<{ incomplete_id: string; short: boolean }>(
    `SELECT claim.document_id AS incomplete_id, claim.document_id = ANY($3::text[]) AS short
     FROM automerge_document_workspace claim
     WHERE claim.landscape_id = $1 AND claim.version_id = $2 AND (claim.document_id = ANY($3::text[]) OR EXISTS (
       SELECT 1 FROM automerge_storage storage
       WHERE split_part(storage.key, '/', 1) = claim.document_id AND split_part(storage.key, '/', 2) = 'unreadable'))`,
    [key.landscapeId, key.versionId, [...loadedShort()]],
  )
  for (const row of claimed) if (row.short) found.add(row.incomplete_id)
  for (const id of await withContentSetAside(db, claimed.map((row) => row.incomplete_id).filter((id) => !found.has(id)))) found.add(id)
  return found
}

export interface IncompleteDocumentFact { documentId: string; role: DocumentRole; state: IncidentState }

/** Is storage known not to hold this document whole, by any trace of it? */
export async function isStoredIncomplete(db: Queryable, documentId: string): Promise<boolean> {
  if (loadedShort().has(documentId)) return true
  const { rows } = await db.query<{ incomplete: boolean }>(
    'SELECT EXISTS (SELECT 1 FROM read_model_incomplete_documents WHERE document_id = $1 AND resolved_at IS NULL) AS incomplete', [documentId])
  return rows[0]?.incomplete === true || (await withContentSetAside(db, [documentId])).length > 0
}

/** For `fsck`. Null when the question cannot be answered. */
export async function gatherIncompleteDocuments(db: Queryable, key: WorkspaceKey): Promise<IncompleteDocumentFact[] | null> {
  try {
    const ids = [...await incompleteDocumentsOf(db, key)].sort()
    const { rows } = await db.query<{ document_id: string; role: DocumentRole; state: IncidentState }>(
      'SELECT document_id, role, state FROM read_model_incomplete_documents WHERE document_id = ANY($1::text[]) AND resolved_at IS NULL', [ids])
    const known = new Map(rows.map((row) => [row.document_id, row]))
    // Loaded short here, and no server has seen it yet.
    return ids.map((documentId) => ({ documentId, role: known.get(documentId)?.role ?? 'unknown', state: known.get(documentId)?.state ?? 'observed' }))
  } catch (error) {
    console.warn(`[incomplete-documents] could not read the incidents of ${key.landscapeId}/${key.versionId}`, error)
    return null
  }
}

/** Never a silent refusal: which operation, which documents. */
export function noteRefusedMaintenance(operation: string, key: WorkspaceKey, documents: Iterable<string>): void {
  console.warn(JSON.stringify({
    event: 'maintenance.refused_incomplete_document', operation,
    workspace: `${key.landscapeId}/${key.versionId}`, documents: [...documents],
  }))
}

/**
 * The DIAGRAM documents. An incomplete one does not refuse the workspace: only
 * its flow rows are read from it, and they are left as they were served. No
 * proof covers these documents, so they are looked at here: the ones loaded
 * short, and the ones an earlier process left a trace of.
 *
 * This class is the only place that chooses it: every other document refuses
 * its workspace.
 */
export class DiagramDocumentGuard {
  #traced: Promise<Set<string>> | null = null
  constructor(
    private readonly db: Queryable,
    private readonly key: WorkspaceKey,
    private readonly flush: (documentId: string) => Promise<unknown>,
  ) {}

  /** May the rows read from this document be replaced by what it now says? */
  async mayProject(handle: DocHandle<unknown>): Promise<boolean> {
    const documentId = String(handle.documentId)
    // Asked again at the next diagram when it failed.
    const traced = await (this.#traced ??= this.#readTraced().catch((error: unknown) => { this.#traced = null; throw error }))
    if (!loadedShort().has(documentId) && !traced.has(documentId)) return true
    // What memory got back since must be in the rows that are judged.
    await this.flush(documentId)
    const watermarkPost = await captureArrivalWatermark(this.db)
    const open = (await loadOpenIncidents(this.db, [documentId])).get(documentId) ?? null
    const { verdict, heads, trace } = await surveyStoredDocument(documentId, await readStoredRows(this.db, documentId), open)
    if (verdict.kind === 'complete') {
      // Storage has it all and memory does not: the merge is a change of the
      // document, and that change comes back here.
      if (!settleLoadedShort(documentId, handle.doc(), heads!)) { await rereadStored(this.db, handle); return false }
      if (open) await resolveIncident(this.db, open, watermarkPost)
      traced.delete(documentId)
      return true
    }
    const state = verdict.kind === 'accepted' ? 'accepted' : 'observed'
    await recordIncomplete(this.db, {
      documentId, context: { key: this.key, roleOf: () => 'diagram' }, state, seen: trace, judged: open, watermarkPost,
      alsoAccepted: verdict.kind === 'accepted' ? verdict.alsoMissing : [],
    })
    if (open?.state !== state) {
      console.warn(JSON.stringify({ event: 'read_model.stored_document_incomplete',
        workspace: `${this.key.landscapeId}/${this.key.versionId}`, role: 'diagram', documentId, state }))
    }
    return verdict.kind === 'accepted'
  }

  async #readTraced(): Promise<Set<string>> {
    const { rows } = await this.db.query<{ traced_id: string }>(
      `SELECT document_id AS traced_id FROM read_model_incomplete_documents
       WHERE landscape_id = $1 AND version_id = $2 AND resolved_at IS NULL
       UNION
       SELECT claim.document_id FROM automerge_document_workspace claim
       WHERE claim.landscape_id = $1 AND claim.version_id = $2 AND EXISTS (
         SELECT 1 FROM automerge_storage storage
         WHERE split_part(storage.key, '/', 1) = claim.document_id AND split_part(storage.key, '/', 2) = 'unreadable')`,
      [this.key.landscapeId, this.key.versionId],
    )
    return new Set(rows.map((row) => row.traced_id))
  }
}
