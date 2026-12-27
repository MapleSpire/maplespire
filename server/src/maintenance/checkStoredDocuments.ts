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
 * Which workspaces a server of this version would refuse, or serve
 * from an incomplete document. To run from the NEW image on the database of
 * the OLD one, before an upgrade: it needs no migration, reads only tables
 * every earlier schema has (a missing optional one is skipped), and PostgreSQL
 * itself refuses it any write.
 *
 * It answers for the moment it runs. An older server can still erase damaged
 * bytes, or hold changes it has not saved: run it again once that server is
 * stopped, right before the upgrade.
 */

import type { Pool, PoolClient } from 'pg'
import type { DocumentRole } from '../readModel/incompleteDocumentStore.js'
import type { RefusalReason } from '../readModel/incompleteDocumentVerdict.js'
import { metaDocumentIdOf } from '../readModel/projectorService.js'
import { readStoredRows, roleByFields, surveyStoredDocument, type StoredRow } from '../readModel/storedDocumentSurvey.js'
import { readPinnedChunks, VersionCopyLostChunkError } from '../readModel/versionCopyStorage.js'
import { enumerateMaintainableWorkspaces } from './maintainableWorkspaces.js'

export interface AffectedDocument {
  workspace: string | null
  documentId: string
  role: DocumentRole
  reason: RefusalReason | 'lost-copy-chunk'
  /** `refused`: the whole workspace would answer 503. */
  effect: 'refused' | 'served-incomplete' | 'unknown-workspace'
}
export interface StoredDocumentsCheck {
  database: string
  schema: string
  documents: number
  rows: number
  workspaces: number
  affected: AffectedDocument[]
  /** Workspaces whose root has no stored row: nothing of them was checked. */
  rootless: string[]
  /** Documents a workspace claims and storage has nothing of. */
  claimedWithoutContent: string[]
  /** Documents nothing could be decided about. Not an "all clear". */
  undecided: Array<{ documentId: string; error: string }>
}

export async function checkStoredDocuments(db: Pool, progress: (done: number, total: number) => void = () => {}): Promise<StoredDocumentsCheck> {
  const client = await db.connect()
  let broken: Error | undefined
  try {
    // One snapshot for the lists and the rows, and no write possible.
    await client.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY')
    const result = await check(client, progress)
    await client.query('COMMIT')
    return result
  } catch (error) {
    await client.query('ROLLBACK').catch((rollback: Error) => { broken = rollback })
    throw error
  } finally {
    client.release(broken)
  }
}

async function check(client: PoolClient, progress: (done: number, total: number) => void): Promise<StoredDocumentsCheck> {
  const where = (await client.query<{ database: string; schema: string }>(
    'SELECT current_database() AS database, current_schema() AS schema')).rows[0]!
  const exists = async (table: string) => (await client.query<{ yes: boolean }>('SELECT to_regclass($1) IS NOT NULL AS yes', [table])).rows[0]!.yes
  const documents = (await client.query<{ id: string }>(
    `SELECT DISTINCT split_part(key, '/', 1) AS id FROM automerge_storage
     WHERE split_part(key, '/', 2) IN ('snapshot', 'incremental', 'unreadable') ORDER BY 1`)).rows.map(({ id }) => id)
  const owner = new Map((await client.query<{ id: string; workspace: string }>(
    `SELECT document_id AS id, landscape_id || '/' || version_id AS workspace FROM automerge_document_workspace`)).rows
    .map(({ id, workspace }) => [id, workspace]))
  const versions = await enumerateMaintainableWorkspaces(client)
  const roots = new Set<string>()
  for (const { landscapeId, versionId, rootUrl } of versions) {
    const id = rootUrl ? metaDocumentIdOf(rootUrl) : null
    if (!id) continue
    roots.add(id)
    if (!owner.has(id)) owner.set(id, `${landscapeId}/${versionId}`)
  }
  const statics = new Set(await exists('read_model_static_workspaces')
    ? (await client.query<{ workspace: string }>(`SELECT landscape_id || '/' || version_id AS workspace FROM read_model_static_workspaces`)).rows.map((row) => row.workspace)
    : [])
  // A diagram of a version copy has no row of its own until it is opened: it
  // is read from the rows its request pinned.
  const lazy = await exists('read_model_version_copy_documents')
    ? (await client.query<{ id: string; source: string; landscape_id: string; version_id: string }>(
      `SELECT copy_document_id AS id, source_document_id AS source, landscape_id, version_id
       FROM read_model_version_copy_documents WHERE state = 'lazy' AND copy_document_id IS NOT NULL`)).rows
    : []

  const result: StoredDocumentsCheck = {
    ...where, documents: documents.length + lazy.length, rows: 0, workspaces: versions.length,
    affected: [], rootless: [], claimedWithoutContent: [], undecided: [],
  }
  let done = 0
  const survey = async (documentId: string, workspace: string | null, read: () => Promise<StoredRow[]>) => {
    try {
      const stored = await read()
      result.rows += stored.length
      const { verdict, seen } = await surveyStoredDocument(documentId, stored)
      if (verdict.kind === 'refused') {
        const role = roots.has(documentId) ? 'root' : roleByFields(seen?.fields ?? [])
        result.affected.push({ workspace, documentId, role, reason: verdict.reason,
          effect: !workspace ? 'unknown-workspace' : role === 'diagram' || statics.has(workspace) ? 'served-incomplete' : 'refused' })
      }
    } catch (error) {
      if (error instanceof VersionCopyLostChunkError) {
        result.affected.push({ workspace, documentId, role: 'diagram', reason: 'lost-copy-chunk', effect: 'served-incomplete' })
      } else if (typeof (error as { code?: unknown }).code === 'string') {
        // PostgreSQL's: the transaction is over, nothing after it can be read.
        throw error
      } else result.undecided.push({ documentId, error: error instanceof Error ? error.message : String(error) })
    }
    progress(done += 1, result.documents)
  }
  for (const documentId of documents) await survey(documentId, owner.get(documentId) ?? null, () => readStoredRows(client, documentId))
  for (const copy of lazy) {
    await survey(copy.id, `${copy.landscape_id}/${copy.version_id}`,
      () => readPinnedChunks(client, { landscapeId: copy.landscape_id, versionId: copy.version_id }, copy.source))
  }
  const read = new Set([...documents, ...lazy.map(({ id }) => id)])
  result.rootless = [...roots].filter((id) => !read.has(id)).map((id) => owner.get(id)!).sort()
  result.claimedWithoutContent = [...owner.keys()].filter((id) => !read.has(id)).sort()
  return result
}

/** 0: every document was read and is whole. 1: some are not. 2: not proven. */
export function checkExitCode(result: StoredDocumentsCheck): 0 | 1 | 2 {
  if (!result.documents || !result.workspaces || result.undecided.length || result.rootless.length) return 2
  return result.affected.length ? 1 : 0
}

export function describeCheck(result: StoredDocumentsCheck): string[] {
  const affected = (effect: AffectedDocument['effect'], title: string) => {
    const of = result.affected.filter((document) => document.effect === effect)
    return of.length ? [title, ...of.map((document) => `  ${document.workspace ?? '(no workspace)'} ${document.role} ${document.documentId}: ${document.reason}`)] : []
  }
  return [
    `database ${result.database}, schema ${result.schema}: ${result.documents} document(s), ${result.rows} row(s), ${result.workspaces} workspace(s)`,
    ...affected('refused', 'Workspaces that would answer 503 after the upgrade:'),
    ...affected('served-incomplete', 'Incomplete, and served all the same:'),
    ...affected('unknown-workspace', 'Incomplete, claimed by no workspace:'),
    ...(result.claimedWithoutContent.length
      ? [`Claimed by a workspace, nothing stored (not new, not part of this check): ${result.claimedWithoutContent.length}`] : []),
    ...(result.rootless.length ? ['The root of these workspaces has no stored row:', ...result.rootless.map((workspace) => `  ${workspace}`)] : []),
    ...(result.undecided.length ? ['NOT DECIDED:', ...result.undecided.map(({ documentId, error }) => `  ${documentId}: ${error}`)] : []),
    ['Every stored document is whole.', 'Do not upgrade before these are dealt with.', 'INCOMPLETE CHECK: this is not an all clear.'][checkExitCode(result)]!,
  ]
}
