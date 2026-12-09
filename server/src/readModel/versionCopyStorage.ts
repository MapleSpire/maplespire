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
 * the summary version copy — reading a document AS IT WAS at a summary copy's request, from
 * the chunk keys the request pinned (`versionCopySchema.ts`).
 *
 * A pinned chunk is read from `automerge_storage` when it is still there and
 * from `read_model_version_copy_chunks` when the copy-on-delete trigger moved
 * it there — in ONE statement, so a delete committing between two reads cannot
 * make a chunk vanish from both. A pin with neither is a LOST chunk and a
 * throw, never a partial document: the copy would otherwise publish a state
 * its source never had.
 *
 * Two readers:
 *  - `readPinnedChunks` / `materializePinnedDocument` — the job, cloning a
 *    mutable document of the source at the request instant;
 *  - `versionCopyAwareStorage` — a storage adapter view for the static cold
 *    build: a copy's DiagramDoc is FORKED ON FIRST OPEN (`versionCopy.ts`,
 *    `ensureVersionCopyDiagram`), so until then its id has no chunk of its
 *    own and reads as its source's pinned chunks. Every other document reads
 *    through unchanged; the view never writes.
 */

import * as A from '@automerge/automerge'
import type { Chunk, StorageAdapterInterface, StorageKey } from '@automerge/automerge-repo'
import type { WorkspaceKey } from './projector.js'
import type { Queryable } from './types.js'

export class VersionCopyLostChunkError extends Error {
  constructor(readonly workspace: WorkspaceKey, readonly sourceDocumentId: string, readonly keys: string[]) {
    super(`version copy ${workspace.landscapeId}/${workspace.versionId}: ${keys.length} pinned chunk(s) of `
      + `${sourceDocumentId} are in neither automerge_storage nor read_model_version_copy_chunks (${keys.slice(0, 3).join(', ')})`)
    this.name = 'VersionCopyLostChunkError'
  }
}

export interface PinnedChunk { key: string; data: Uint8Array }

const isContentChunk = (key: string): boolean => {
  const kind = key.split('/')[1]
  return kind === 'snapshot' || kind === 'incremental'
}

/** The pinned content chunks of one source document, snapshots first. */
export async function readPinnedChunks(
  db: Queryable,
  copy: WorkspaceKey,
  sourceDocumentId: string,
): Promise<PinnedChunk[]> {
  const { rows } = await db.query<{ key: string; data: Buffer | null }>(
    `SELECT pin.key, COALESCE(stored.data, kept.data) AS data
       FROM read_model_version_copy_pins pin
       LEFT JOIN automerge_storage stored ON stored.key = pin.key
       LEFT JOIN read_model_version_copy_chunks kept
         ON kept.landscape_id = pin.landscape_id AND kept.version_id = pin.version_id AND kept.key = pin.key
      WHERE pin.landscape_id = $1 AND pin.version_id = $2 AND pin.source_document_id = $3
      ORDER BY (split_part(pin.key, '/', 2) <> 'snapshot'), pin.key`,
    [copy.landscapeId, copy.versionId, sourceDocumentId],
  )
  const lost = rows.filter((row) => row.data === null).map((row) => row.key)
  if (lost.length) throw new VersionCopyLostChunkError(copy, sourceDocumentId, lost)
  return rows.filter((row) => isContentChunk(row.key)).map((row) => ({ key: row.key, data: new Uint8Array(row.data!) }))
}

/** The document the chunks make, loaded in order (a snapshot and incrementals
 * are both change containers). Null when nothing was pinned. The caller frees
 * it (`A.free`). */
export function loadChunks(chunks: readonly PinnedChunk[]): A.Doc<Record<string, unknown>> | null {
  if (!chunks.length) return null
  let doc = A.init<Record<string, unknown>>()
  for (const chunk of chunks) doc = A.loadIncremental(doc, chunk.data)
  return doc
}

/** A plain JSON copy of the document at the request instant, or null when
 * the request pinned no chunk of it. */
export async function materializePinnedDocument(
  db: Queryable,
  copy: WorkspaceKey,
  sourceDocumentId: string,
): Promise<Record<string, unknown> | null> {
  const doc = loadChunks(await readPinnedChunks(db, copy, sourceDocumentId))
  if (!doc) return null
  try {
    return JSON.parse(JSON.stringify(doc)) as Record<string, unknown>
  } finally {
    A.free(doc)
  }
}

interface LazyTarget { copy: WorkspaceKey; sourceDocumentId: string; materialized: boolean }

async function lazyTargetOf(db: Queryable, documentId: string): Promise<LazyTarget | null> {
  const { rows } = await db.query<{ landscape_id: string; version_id: string; source_document_id: string; state: string }>(
    `SELECT landscape_id, version_id, source_document_id, state
       FROM read_model_version_copy_documents
      WHERE copy_document_id = $1 AND state IN ('lazy', 'materialized')`,
    [documentId],
  )
  const row = rows[0]
  return row ? {
    copy: { landscapeId: row.landscape_id, versionId: row.version_id },
    sourceDocumentId: row.source_document_id,
    materialized: row.state === 'materialized',
  } : null
}

/**
 * The storage view (see the module header). Only a content `loadRange` of a
 * document with NO chunk of its own consults the copy's ledger, so a document
 * that has storage — every document but a not-yet-forked copy DiagramDoc —
 * costs nothing extra. Writes are not this view's business: they go to the
 * wrapped adapter (the cold build wraps this in `readOnlyStorage`).
 */
export function versionCopyAwareStorage(db: Queryable, storage: StorageAdapterInterface): StorageAdapterInterface {
  return {
    load: (key) => storage.load(key),
    loadRange: async (prefix: StorageKey): Promise<Chunk[]> => {
      const own = await storage.loadRange(prefix)
      const documentId = prefix[0]
      const content = prefix.length === 1 || prefix[1] === 'snapshot' || prefix[1] === 'incremental'
      if (own.length || !documentId || !content) return own
      const target = await lazyTargetOf(db, documentId)
      if (!target) return own
      // Forked between the own read above and the ledger read (review round
      // 3): its rows are committed — read them, never the empty read.
      if (target.materialized) return storage.loadRange(prefix)
      // A LOST pin answers "no chunk" here, never a throw: this runs inside
      // automerge-repo's storage source, where a rejection is unhandled (it
      // escapes to the process). The document then reads unavailable, and the
      // loss is the copy's publication gate's to report (`lostPins`,
      // `versionCopy.ts`) and fsck's (`document-present`).
      let chunks: PinnedChunk[]
      try {
        chunks = await readPinnedChunks(db, target.copy, target.sourceDocumentId)
      } catch (error) {
        if (error instanceof VersionCopyLostChunkError) return []
        throw error
      }
      // No pin left: a fork committed between the ledger read and the pins
      // read (it releases them; review round 3) — its rows are the
      // document's now.
      if (!chunks.length) return storage.loadRange(prefix)
      return chunks
        .map((chunk) => ({ parts: chunk.key.split('/'), data: chunk.data }))
        .filter(({ parts }) => prefix.length === 1 || parts[1] === prefix[1])
        .map(({ parts, data }) => ({ key: [documentId, ...parts.slice(1)], data }))
    },
    save: (key, data) => storage.save(key, data),
    remove: (key) => storage.remove(key),
    removeRange: (prefix) => storage.removeRange(prefix),
  }
}
