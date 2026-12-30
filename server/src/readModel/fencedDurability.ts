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

import * as A from '@automerge/automerge'
import {
  isValidAutomergeUrl, type AutomergeUrl, type DocHandle, type Repo,
} from '@automerge/automerge-repo'
import { storeHeads } from '../durableWrites.js'
import {
  buildFencedShadow, decodeFencedChanges, fencedBaselineDeletions, FENCED_FORWARD_COLLECTIONS, isForwardableFencedKind,
} from './fencedForward.js'
import type { WorkspaceKey } from './projector.js'

/**
 * is what a tab wrote in a FENCED document safe at the server?
 *
 * The document itself never takes the write (`fencedForward.ts`): its changes
 * are stored apart, then forwarded to the documents that serve everyone. Asked
 * of the document alone, the answer was « no » for ever, and the tab said
 * « Saving » until it was closed.
 *
 * `safe` needs all of it: every head asked about is stored and applies (no
 * dependency missing), the forward of everything stored has completed, and
 * nothing in it was left aside. What the server left aside:
 *  - a field somebody else had changed (an open row of
 *    `read_model_overlay_conflicts`): no screen shows those rows, so an answer
 *    « safe » would drop the writer's value without a word;
 *  - a deletion, unless ModelMeta lists it: a tab gives up its own record of a
 *    deletion on this answer;
 *  - a field of a diagram the baseline registry holds (its name, for one): the
 *    forward counts on the diagram's own document to carry it, and a diagram
 *    renamed from the list while closed never wrote there. Safe only once the
 *    served row shows the value. What a diagram CONTAINS is not compared: its
 *    own document carries it, and this copy follows late.
 * Not in the list: an edit of an entity ModelMeta says is deleted. It is
 * dropped, as everywhere: the deletion wins.
 *
 * A write that was refused, too large, past the bound of its document or in a
 * kind that is not forwarded is not stored, so it is never `safe`.
 */
export interface FencedVerdict {
  safe: boolean
  /** The deletions left aside, when nothing else is missing: a tab that
   * brought these entities back has nothing left to save. */
  deletionsLeftAside?: string[]
  /** The diagrams whose fields everyone reads otherwise, under the same
   * condition: a tab that carried them to the diagram's own document, or gave
   * way to a later change there, has nothing left to save. */
  diagramsLeftAside?: string[]
}

const NOT_SAFE: FencedVerdict = { safe: false }
/** Past this, a list is not worth sending: the answer stays « no ». */
export const DELETIONS_LEFT_ASIDE_MAX = 512

interface Queryable {
  query<T>(sql: string, values: unknown[]): Promise<{ rows: T[] }>
}

interface StateRow {
  kind: string
  received_revision: string
  forwarded_revision: string
  received_at: string
  in_conflict: string[]
  deleted: string[]
  changes?: Buffer[]
}

/** One statement, so one snapshot: a change stored between two reads would be
 * taken for forwarded. Only a document the static plane still lists. */
const stateSql = (withChanges: boolean) => `
  SELECT fenced.kind, fenced.received_revision::text, fenced.forwarded_revision::text, fenced.received_at::text,
         ARRAY(SELECT conflict.entity_id FROM read_model_overlay_conflicts conflict
                WHERE conflict.landscape_id = $1 AND conflict.version_id = $2 AND conflict.status = 'open'
                  AND conflict.historical_document_id = $3
                  AND conflict.conflict_paths <> ARRAY['$fenced-deletion']) AS in_conflict,
         ARRAY(SELECT source.entity_id FROM read_model_fenced_forward_sources source
                WHERE source.landscape_id = $1 AND source.version_id = $2 AND source.source_document_id = $3
                  AND (source.value IS NULL OR source.value = 'null'::jsonb)
                ORDER BY source.entity_id) AS deleted
         ${withChanges ? `, ARRAY(SELECT stored.change FROM read_model_fenced_changes stored
                WHERE stored.landscape_id = $1 AND stored.version_id = $2 AND stored.document_id = $3
                ORDER BY stored.received_at, stored.change_hash) AS changes` : ''}
    FROM read_model_fenced_documents fenced
    JOIN read_model_static_documents listed
      ON listed.landscape_id = fenced.landscape_id AND listed.version_id = fenced.version_id
     AND listed.document_id = fenced.document_id
   WHERE fenced.landscape_id = $1 AND fenced.version_id = $2 AND fenced.document_id = $3`

/** What the stored changes of one revision amount to. A tab asks again every
 * 750 ms, and applying the changes is synchronous work: done once per revision. */
interface Digest {
  applied: ReadonlySet<string>
  /** Registry only: for objects and connections the forward itself records what
   * the writer deleted (`read_model_fenced_forward_sources`, a null value), its
   * own creations included. */
  deletedDiagrams: readonly string[]
  diagramFields: readonly DiagramField[]
}
interface DiagramField { id: string; field: string; value: unknown }
const DIGESTS_MAX = 256
const digests = new Map<string, Digest>()

export async function fencedVerdict(
  repo: Repo,
  db: Queryable,
  workspace: WorkspaceKey,
  handle: DocHandle<unknown>,
  heads: readonly string[],
): Promise<FencedVerdict> {
  const { documentId } = handle
  const values = [workspace.landscapeId, workspace.versionId, documentId]
  const read = async (withChanges: boolean) => (await db.query<StateRow>(stateSql(withChanges), values)).rows[0]
  const settled = (row: StateRow | undefined): row is StateRow => (
    row !== undefined && isForwardableFencedKind(row.kind)
    && Number(row.received_revision) > 0 && row.forwarded_revision === row.received_revision
  )
  let row = await read(false)
  if (!settled(row)) return NOT_SAFE
  const baseline = handle.doc() as A.Doc<Record<string, unknown>> | undefined
  if (!baseline) return NOT_SAFE
  const keyOf = (state: StateRow) => [...values, state.received_revision, state.received_at, ...A.getHeads(baseline)].join('/')
  let digest = digests.get(keyOf(row))
  if (!digest) {
    row = await read(true)
    if (!settled(row)) return NOT_SAFE
    const shadow = buildFencedShadow(baseline, decodeFencedChanges((row.changes ?? []).map((bytes) => new Uint8Array(bytes))))
    digest = {
      applied: new Set(shadow.applied.map((change) => change.hash)),
      deletedDiagrams: row.kind === 'registry' ? fencedBaselineDeletions(baseline, shadow.doc, 'diagrams') : [],
      diagramFields: row.kind === 'registry' ? changedDiagramFields(baseline, shadow.doc) : [],
    }
    if (digests.size >= DIGESTS_MAX) digests.clear()
    digests.set(keyOf(row), digest)
  }
  const { applied } = digest
  const deleted = row.kind === 'registry' ? digest.deletedDiagrams : row.deleted
  if (!heads.every((head) => applied.has(head) || A.hasHeads(baseline, [head]))) return NOT_SAFE
  const unserved = await notServed(db, workspace, digest.diagramFields)
  if (unserved.length > DELETIONS_LEFT_ASIDE_MAX) return NOT_SAFE
  const names = unserved.length ? { diagramsLeftAside: unserved } : {}
  if (!deleted.length && !row.in_conflict.length) return { safe: !unserved.length, ...names }
  const collection = FENCED_FORWARD_COLLECTIONS[row.kind as keyof typeof FENCED_FORWARD_COLLECTIONS]
  const listed = await storedDeletions(repo, db, workspace, collection)
  // Deleted since by somebody: the conflict has no entity left to be about.
  if (row.in_conflict.some((id) => !listed.has(id))) return NOT_SAFE
  const leftAside = deleted.filter((id) => !listed.has(id))
  if (!leftAside.length) return { safe: !unserved.length, ...names }
  return leftAside.length > DELETIONS_LEFT_ASIDE_MAX ? NOT_SAFE : { safe: false, deletionsLeftAside: leftAside, ...names }
}

/** What the diagram's own document carries (`Diagram`), not compared here. */
const CARRIED_BY_THE_DIAGRAM = new Set(['objectIds', 'connectionIds', 'groupIds', 'objectScopes'])

function changedDiagramFields(baseline: A.Doc<Record<string, unknown>>, shadow: A.Doc<Record<string, unknown>>): DiagramField[] {
  const before = (baseline.diagrams ?? {}) as Record<string, Record<string, unknown>>
  const after = (shadow.diagrams ?? {}) as Record<string, Record<string, unknown>>
  const out: DiagramField[] = []
  for (const [id, was] of Object.entries(before)) {
    const now = after[id]
    if (!now) continue
    for (const field of new Set([...Object.keys(was), ...Object.keys(now)])) {
      if (CARRIED_BY_THE_DIAGRAM.has(field) || same(was[field], now[field])) continue
      out.push({ id, field, value: now[field] })
    }
  }
  return out
}

const same = (left: unknown, right: unknown) => JSON.stringify(left ?? null) === JSON.stringify(right ?? null)

/** The diagrams everyone reads with other values than these. */
async function notServed(db: Queryable, workspace: WorkspaceKey, fields: readonly DiagramField[]): Promise<string[]> {
  if (!fields.length) return []
  const { rows } = await db.query<{ id: string; data: Record<string, unknown> }>(
    'SELECT id, data FROM ro_diagrams WHERE landscape_id = $1 AND version_id = $2 AND id = ANY($3::text[])',
    [workspace.landscapeId, workspace.versionId, [...new Set(fields.map(({ id }) => id))]],
  )
  const data = new Map(rows.map((row) => [row.id, row.data]))
  return [...new Set(fields.filter(({ id, field, value }) => !data.has(id) || !same(data.get(id)?.[field], value)).map(({ id }) => id))]
}

/** Which of these documents hold fenced writes: one query for the whole request,
 * so an ordinary document still on its way costs nothing more. */
export async function fencedAmong(db: Queryable, workspace: WorkspaceKey, documentIds: readonly string[]): Promise<Set<string>> {
  if (!documentIds.length) return new Set()
  const { rows } = await db.query<{ document_id: string }>(
    `SELECT document_id FROM read_model_fenced_documents
      WHERE landscape_id = $1 AND version_id = $2 AND document_id = ANY($3::text[])`,
    [workspace.landscapeId, workspace.versionId, [...documentIds]],
  )
  return new Set(rows.map((row) => row.document_id))
}

const LISTS = { objects: 'deletedObjectIds', connections: 'deletedConnectionIds', diagrams: 'deletedDiagramIds' } as const

/** The deletions ModelMeta lists, once they are STORED: in memory only, a
 * crash would undo one that a tab gave up on this answer. */
async function storedDeletions(
  repo: Repo, db: Queryable, workspace: WorkspaceKey, collection: keyof typeof LISTS,
): Promise<ReadonlySet<string>> {
  const none = new Set<string>()
  const { rows } = await db.query<{ document_id: string }>(
    `SELECT document_id FROM read_model_static_documents
      WHERE landscape_id = $1 AND version_id = $2 AND kind = 'model-meta'`,
    [workspace.landscapeId, workspace.versionId],
  )
  // The static plane lists exactly one; anything else is not judged here.
  if (rows.length !== 1) return none
  const url = `automerge:${rows[0].document_id}`
  if (!isValidAutomergeUrl(url)) return none
  // Not held yet: asked for, and the tab asks again.
  const state = repo.findWithProgress<Record<string, unknown>>(url as AutomergeUrl).peek()
  const doc = state.state === 'ready' ? state.handle.doc() : undefined
  if (state.state !== 'ready' || !doc) return none
  const list = doc[LISTS[collection]]
  const ids = new Set(Array.isArray(list) ? list.filter((id): id is string => typeof id === 'string') : [])
  return ids.size && await storeHeads(repo, state.handle as DocHandle<unknown>, A.getHeads(doc)) ? ids : none
}
