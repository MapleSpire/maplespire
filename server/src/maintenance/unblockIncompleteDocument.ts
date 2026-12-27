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
 * The way out of a workspace refused for an incomplete stored
 * document, when the lost change will not come back (decided
 * 2026-12-22). By hand, never on a schedule or at a start:
 *
 *  1. PREVIEW, the default: which documents are incomplete, and which served
 *     rows would recede or vanish. Nothing is written.
 *  2. CONFIRM, with the digest the preview printed: the documents are read
 *     again under the workspace's lifecycle lock, and the acceptance is
 *     refused when they are no longer in that state (the change came back, or
 *     more was lost). It writes the acceptance and its audit line, nothing
 *     else: no stored row is deleted, and the servers rebuild the workspace
 *     themselves at its next request.
 *
 * The accepted document gets no certificate, so its maintenance stays refused
 * and its bytes stay in storage. If the change comes back later, it is applied
 * as any late change is, and the incident closes by itself.
 */

import { createHash } from 'node:crypto'
import * as Automerge from '@automerge/automerge'
import type { StorageAdapterInterface } from '@automerge/automerge-repo'
import type { Pool } from 'pg'
import { captureArrivalWatermark, isAside } from '../readModel/arrivalWatermark.js'
import { acceptIncident, loadOpenIncidents, type DocumentRole } from '../readModel/incompleteDocumentStore.js'
import type { WorkspaceKey } from '../readModel/projector.js'
import { metaDocumentIdOf, metaView } from '../readModel/projectorService.js'
import { previewRebuild, type RebuildPreview } from '../readModel/rebuildPreview.js'
import { readRowParts } from '../readModel/storedDocumentState.mjs'
import { isStaticReadModelWorkspace } from '../readModel/staticWorkspace.js'
import { readStoredRows, roleByFields, surveyStoredDocument, type DocumentSurvey } from '../readModel/storedDocumentSurvey.js'
import type { Queryable } from '../readModel/types.js'
import { withLifecycleApplyLock } from './lifecycleApplyLock.js'

export interface IncompleteDocument extends DocumentSurvey { role: DocumentRole }

export type UnblockReport = Outcome & {
  /** Incomplete, unopenable, and in no list the workspace is built from: they
   * refuse nothing, and nothing of them can be accepted. */
  aside: string[]
}

type Outcome =
  | { outcome: 'no-workspace' | 'nothing-to-accept' | 'lock-unavailable' | 'static-workspace'; documents: IncompleteDocument[] }
  /** Bytes no decoder can open, in a way that says nothing of what is lost. */
  | { outcome: 'undecodable'; documents: IncompleteDocument[] }
  | { outcome: 'preview'; documents: IncompleteDocument[]; digest: string; rebuild: RebuildPreview }
  | { outcome: 'moved'; documents: IncompleteDocument[]; digest: string }
  | { outcome: 'accepted'; documents: IncompleteDocument[]; digest: string; exclusionProven: boolean }

/** What an acceptance covers. Not the heads: editing goes on in a refused
 * workspace, and would make every digest stale. */
const lossOf = (document: IncompleteDocument) => ({
  missing: [...new Set([...document.trace.missing, ...document.gone])].sort(),
  orphans: [...document.trace.orphans],
  unreadable: [...document.trace.unreadable],
})

export function lossDigest(key: WorkspaceKey, documents: readonly IncompleteDocument[]): string {
  return createHash('sha256').update(JSON.stringify([key.landscapeId, key.versionId,
    ...documents.map((document) => [document.documentId, lossOf(document)])])).digest('hex')
}

/** The documents the workspace is built from, by what storage still reads of
 * the root and of the ModelMeta. One of these two that does not open is in the
 * set itself, and stops the command. */
async function builtFrom(db: Queryable, rootId: string): Promise<Set<string>> {
  const listed = new Set([rootId])
  const read = async (documentId: string | null) => {
    if (!documentId) return {}
    const { doc } = readRowParts((await readStoredRows(db, documentId)).filter(({ key }) => !isAside(key)))
    try { return Automerge.toJS(doc) as Record<string, unknown> } finally { Automerge.free(doc) }
  }
  const list = (urls: readonly unknown[]) => {
    for (const url of urls) {
      const id = typeof url === 'string' ? metaDocumentIdOf(url) : null
      if (id) listed.add(id)
    }
  }
  const root = await read(rootId)
  list([root.modelMetaUrl, root.modelUrl, ...(Array.isArray(root.shardUrls) ? root.shardUrls : [])])
  // As the projector reads it: after an epoch roll, other fields rule.
  const meta = metaView(await read(typeof root.modelMetaUrl === 'string' ? metaDocumentIdOf(root.modelMetaUrl) : null))
  list([...(meta?.objectShardUrls ?? []), ...(meta?.connectionShardUrls ?? [])])
  return listed
}

async function refusedDocuments(db: Queryable, key: WorkspaceKey, rootId: string): Promise<{ documents: IncompleteDocument[]; aside: string[] }> {
  const { rows } = await db.query<{ document_id: string }>(
    `SELECT document_id FROM automerge_document_workspace WHERE landscape_id = $1 AND version_id = $2
     UNION SELECT document_id FROM read_model_incomplete_documents
       WHERE landscape_id = $1 AND version_id = $2 AND resolved_at IS NULL
     UNION SELECT $3 ORDER BY 1`,
    [key.landscapeId, key.versionId, rootId],
  )
  const incidents = await loadOpenIncidents(db, rows.map((row) => row.document_id))
  const refused: IncompleteDocument[] = []
  for (const { document_id: documentId } of rows) {
    const open = incidents.get(documentId) ?? null
    const stored = await readStoredRows(db, documentId)
    if (!stored.length && !open) continue
    const survey = await surveyStoredDocument(documentId, stored, open)
    if (survey.verdict.kind !== 'refused') continue
    refused.push({ ...survey, role: documentId === rootId ? 'root' : roleByFields(survey.seen?.fields ?? []) })
  }
  const listed = await builtFrom(db, rootId)
  const aside = refused.filter((document) => isUndecodable(document) && !listed.has(document.documentId))
  return { documents: refused.filter((document) => !aside.includes(document)), aside: aside.map(({ documentId }) => documentId) }
}

export async function unblockIncompleteDocument(options: {
  db: Pool
  storage: StorageAdapterInterface
  workspace: WorkspaceKey
  /** Absent: preview only. */
  confirm?: string
  acceptedBy: string
}): Promise<UnblockReport> {
  const { db, workspace: key, confirm } = options
  const { rows } = await db.query<{ root_url: string | null }>(
    'SELECT root_url FROM versions WHERE landscape_id = $1 AND id = $2', [key.landscapeId, key.versionId])
  const rootUrl = rows[0]?.root_url
  const rootId = rootUrl ? metaDocumentIdOf(rootUrl) : null
  if (!rootUrl || !rootId) return { outcome: 'no-workspace', documents: [], aside: [] }

  if (confirm === undefined) {
    const { documents, aside } = await refusedDocuments(db, key, rootId)
    if (!documents.length) return { outcome: 'nothing-to-accept', documents, aside }
    if (await isStaticReadModelWorkspace(db, key)) return { outcome: 'static-workspace', documents, aside }
    if (documents.some(isUndecodable)) return { outcome: 'undecodable', documents, aside }
    return {
      outcome: 'preview', documents, aside, digest: lossDigest(key, documents),
      rebuild: await previewRebuild({ pool: db, storage: options.storage, key, rootUrl, incomplete: new Set(documents.map(({ documentId }) => documentId)) }),
    }
  }

  const locked = await withLifecycleApplyLock(db, key, async (session): Promise<UnblockReport> => {
    // Every read and the write on the session that holds the lock.
    if (await isStaticReadModelWorkspace(session, key)) return { outcome: 'static-workspace', documents: [], aside: [] }
    const { documents, aside } = await refusedDocuments(session, key, rootId)
    if (!documents.length) return { outcome: 'nothing-to-accept', documents, aside }
    if (documents.some(isUndecodable)) return { outcome: 'undecodable', documents, aside }
    const digest = lossDigest(key, documents)
    if (digest !== confirm) return { outcome: 'moved', documents, aside, digest }
    const watermarkPost = await captureArrivalWatermark(session)
    await session.query('BEGIN')
    try {
      for (const document of documents) {
        await acceptIncident(session, {
          documentId: document.documentId, key, role: document.role, ...lossOf(document), heads: document.trace.heads,
          digest, acceptedBy: options.acceptedBy, watermarkPost,
        })
      }
      await session.query('COMMIT')
    } catch (error) {
      await session.query('ROLLBACK').catch(() => undefined)
      throw error
    }
    return { outcome: 'accepted', documents, aside, digest, exclusionProven: true }
  })
  if (!locked.granted) return { outcome: 'lock-unavailable', documents: [], aside: [] }
  return locked.value.outcome === 'accepted' ? { ...locked.value, exclusionProven: locked.exclusionProven } : locked.value
}

/** No server can open it, so an acceptance would not serve the workspace. With
 * no heads, nothing of it reads: its snapshot is damaged. A diagram's document
 * refuses nothing, and one that lost its fields too is told by the lists. */
export const isUndecodable = ({ verdict, seen, role }: IncompleteDocument) => role !== 'diagram'
  && (!seen?.heads.length || (verdict.kind === 'refused' && verdict.reason === 'undecodable'))

export type ServedAfter = 'served' | 'refused-again' | 'not-opened'

/** Which projection the workspace has. Read BEFORE an acceptance: a server
 * that died left its row marked attached. */
export async function projectionMark(db: Queryable, key: WorkspaceKey): Promise<string | null> {
  const { rows } = await db.query<{ mark: string }>(
    `SELECT concat_ws('/', projector_instance_id, last_projected_at::text) AS mark FROM read_model_projection_state
     WHERE landscape_id = $1 AND version_id = $2 AND projector_attached`, [key.landscapeId, key.versionId])
  return rows[0]?.mark ?? null
}

/** After an acceptance: did a server rebuild the workspace? One must be asked
 * for it (a page opened, `/api/ready` for the default workspace). `aside`: the
 * documents the workspace is no longer built from refuse nothing. */
export async function awaitServed(db: Queryable, key: WorkspaceKey, before: string | null, aside: readonly string[], waitMs: number, pollMs = 1_000): Promise<ServedAfter> {
  const until = Date.now() + waitMs
  for (;;) {
    const { rows } = await db.query<{ blocking: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM read_model_incomplete_documents
           WHERE landscape_id = $1 AND version_id = $2 AND state = 'blocking' AND resolved_at IS NULL
             AND NOT document_id = ANY($3::text[])) AS blocking`,
      [key.landscapeId, key.versionId, [...aside]],
    )
    if (rows[0]?.blocking) return 'refused-again'
    const now = await projectionMark(db, key)
    if (now !== null && now !== before) return 'served'
    if (Date.now() >= until) return 'not-opened'
    await new Promise((resolve) => setTimeout(resolve, pollMs))
  }
}

const SHOWN = 50
const short = (value: unknown) => {
  const text = JSON.stringify(value) ?? 'absent'
  return text.length > 80 ? `${text.slice(0, 77)}...` : text
}

export function describeDocuments(documents: readonly IncompleteDocument[]): string[] {
  return documents.flatMap((document) => [
    `  ${document.role} ${document.documentId}: ${document.verdict.kind === 'refused' ? document.verdict.reason : document.verdict.kind}`,
    ...(document.seen ? [`    ${document.seen.missing.length} missing change(s), ${document.seen.orphans.length} saved change(s) waiting for them, `
      + `${document.seen.unreadable.length} damaged row(s), ${document.gone.length} change(s) seen earlier and gone`] : []),
  ])
}

export function describePreview(rebuild: RebuildPreview): string[] {
  const section = (title: string, origin: RebuildPreview['differences'][number]['origin']) => {
    const all = rebuild.differences.filter((difference) => difference.origin === origin)
    // What is lost first, what appears last.
    const order = { gone: 0, changed: 1, new: 2 }
    const sorted = [...all].sort((a, b) => order[a.change] - order[b.change])
    const count = (change: keyof typeof order) => all.filter((difference) => difference.change === change).length
    return [
      `${title}: ${count('gone')} gone, ${count('changed')} changed, ${count('new')} new`,
      ...sorted.slice(0, SHOWN).flatMap((difference) => [
        `  ${difference.change.padEnd(7)} ${difference.kind} ${difference.id} ${short(difference.name)}`,
        ...difference.fields.map((field) => `            ${field.name}: ${short(field.served)} -> ${short(field.rebuilt)}`),
      ]),
      ...(all.length > SHOWN ? [`  ... ${all.length - SHOWN} more (--json for all)`] : []),
    ]
  }
  return [
    `Served rows now: ${rebuild.servedRows}. After the rebuild:`,
    ...section('From an incomplete document', 'incomplete'),
    ...section('Possibly from an incomplete document (cannot be told)', 'possible'),
    ...section('Ordinary catch-up, unrelated', 'catch-up'),
    ...(rebuild.unreadable.length ? [`Listed documents that cannot be opened at all: ${rebuild.unreadable.join(', ')}`] : []),
  ]
}
