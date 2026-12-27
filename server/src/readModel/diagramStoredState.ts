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

import type { Repo } from '@automerge/automerge-repo'
import { syncedHandle } from '../automergeRepoCompat.js'
import { DiagramDocumentGuard, isLoadedShort } from './incompleteDocumentGuards.js'
import { loadOpenIncidents } from './incompleteDocumentStore.js'
import { roDiagramMeta } from './queries.js'
import type { WorkspaceKey } from './projector.js'
import type { Queryable } from './types.js'

/** Many tabs ask about the same document: judged once for all of them. */
const JUDGED_FOR_MS = 10_000
/** One that has not ended by then is no longer waited for by the next ask. */
const JUDGING_FOR_MS = 60_000
const judgements = new WeakMap<Repo, Map<string, { until: number; done: Promise<unknown> }>>()

function judgedOnce(repo: Repo, documentId: string, forMs: number, judge: () => Promise<unknown>): Promise<unknown> {
  const known = judgements.get(repo) ?? new Map<string, { until: number; done: Promise<unknown> }>()
  judgements.set(repo, known)
  for (const [id, { until }] of known) if (until <= Date.now()) known.delete(id)
  const running = known.get(documentId)
  if (running) return running.done
  const done = judge()
  const shared = { until: Date.now() + JUDGING_FOR_MS, done }
  known.set(documentId, shared)
  // Counted from its end. A failure is not an answer: the next one asks again.
  done.then(() => { shared.until = Date.now() + forMs }, () => { shared.until = 0 })
  return done
}

/** The document this diagram is edited in. A sparse draft has no rows of its
 * own: its manifest names the clone (`ensureSparseDraftDiagram`). */
async function listedDocUrl(db: Queryable, key: WorkspaceKey, diagramId: string): Promise<unknown> {
  const diagram = await roDiagramMeta(db, key, diagramId)
  if (diagram) return diagram.docUrl
  const { rows } = await db.query<{ doc_url: string | null }>(
    `SELECT base_manifest -> 'diagramBases' -> $3::text ->> 'docUrl' AS doc_url FROM versions
     WHERE landscape_id = $1 AND id = $2 AND kind = 'draft'`,
    [key.landscapeId, key.versionId, diagramId],
  )
  return rows[0]?.doc_url
}

/**
 * What the canvas says of an open diagram comes from the incident the
 * administrator is alerted of, never from another reading.
 *
 * `null`: nothing is known of this document under this name, and the canvas
 * says nothing. Only the document the read model lists for this diagram is
 * looked at: the id is the caller's, and judging a shard as a diagram would
 * turn the incident that refuses its workspace into one that does not.
 *
 * No projector may be watching the document (a summary workspace): one this
 * process loaded short is judged here, by the projector's own guard.
 */
export async function diagramStoredState(
  db: Queryable,
  key: WorkspaceKey,
  diagramId: string,
  documentId: string,
  /** Null when this process does not own the workspace: it writes nothing. */
  repo: Repo | null,
  judgedForMs = JUDGED_FOR_MS,
): Promise<{ incomplete: boolean } | null> {
  const docUrl = await listedDocUrl(db, key, diagramId)
  if (typeof docUrl !== 'string' || docUrl.replace(/^automerge:/, '') !== documentId) return null
  const isOpen = async () => (await loadOpenIncidents(db, [documentId])).has(documentId)
  const known = await isOpen()
  const handle = repo && syncedHandle(repo, documentId)
  if (!repo || handle?.state !== 'ready' || !(known || isLoadedShort(handle.url))) return { incomplete: known }
  await judgedOnce(repo, documentId, judgedForMs, () =>
    new DiagramDocumentGuard(db, key, (id) => repo.flush([id as typeof handle.documentId])).mayProject(handle))
  return { incomplete: await isOpen() }
}
