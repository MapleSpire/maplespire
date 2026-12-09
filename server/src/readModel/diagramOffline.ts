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
import type { Queryable } from './types.js'
import {
  decodeReadModelCursor,
  encodeReadModelCursor,
  readModelQueryHash,
  ReadModelCursorError,
} from './cursor.js'
import { servedRowsChangedBy, type ServedRowChanges } from './servedRowDigest.js'

interface DiagramCacheCursor extends Record<string, unknown> {
  id: string
}

export interface DiagramCacheManifest {
  diagramId: string
  objectIds: string[]
  connectionIds: string[]
  groupIds: string[]
  /** the diagram's LIST metadata, so the complete offline copy can
   * answer the Diagrams page (cards, search, type/domain filters) and open a
   * diagram outside the session's window without the server. Absent only from
   * a row whose `data` lacks the field. */
  name?: string
  type?: string
  domainId?: string
  parentObjectId?: string
  /** The DiagramDoc's Automerge URL — what an offline open resolves. */
  docUrl?: string
}

interface DiagramCacheRow extends Record<string, unknown> {
  id: string
  object_ids: unknown
  connection_ids: unknown
  group_ids: unknown
  name: unknown
  type: unknown
  domain_id: unknown
  parent_object_id: unknown
  doc_url: unknown
}

function stringIds(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return [...new Set(value.filter((id): id is string => typeof id === 'string' && id.length > 0))]
}

const text = (value: unknown): string | undefined => typeof value === 'string' && value.length > 0 ? value : undefined

/** One row of `DIAGRAM_CACHE_COLUMNS` → the manifest both feeds serve. */
export function diagramCacheManifestFromRow(row: DiagramCacheRow): DiagramCacheManifest {
  const name = typeof row.name === 'string' ? row.name : undefined
  const type = text(row.type)
  const domainId = text(row.domain_id)
  const parentObjectId = text(row.parent_object_id)
  const docUrl = text(row.doc_url)
  return {
    diagramId: row.id,
    objectIds: stringIds(row.object_ids),
    connectionIds: stringIds(row.connection_ids),
    groupIds: stringIds(row.group_ids),
    ...(name !== undefined ? { name } : {}),
    ...(type ? { type } : {}),
    ...(domainId ? { domainId } : {}),
    ...(parentObjectId ? { parentObjectId } : {}),
    ...(docUrl ? { docUrl } : {}),
  }
}

/** The columns a manifest is built from. Shared by the page feed, the by-ids
 * feed and the digest below, so what the feed reports as changed is exactly
 * what a client fetches. Since the complete offline copy a manifest carries the list metadata
 * (name, type, domain, parent, DiagramDoc URL), so a RENAME is a manifest
 * change and reaches a complete offline copy; layout and every other `data`
 * field moving is still not one. */
const DIAGRAM_CACHE_COLUMNS = `id, object_ids,
    data->'connectionIds' AS connection_ids, data->'groupIds' AS group_ids,
    data->>'name' AS name, data->>'type' AS type, data->>'domainId' AS domain_id,
    parent_object_id, data->>'docUrl' AS doc_url`

/** The served rows for ids `$3`. ONE text for `roDiagramCacheByIds` and
 * `servedDiagramRowsChangedBy`. */
const DIAGRAM_CACHE_ROWS_BY_IDS_SQL = `
  SELECT ${DIAGRAM_CACHE_COLUMNS}
  FROM ro_diagrams
  WHERE landscape_id = $1 AND version_id = $2 AND id = ANY($3::text[])`

/** Point lookup of manifests for the incremental cache feed. Missing ids are
 * tombstones, as for objects and connections. */
export async function roDiagramCacheByIds(
  db: Queryable,
  key: WorkspaceKey,
  ids: string[],
  docs?: DiagramDocSource,
  docByteBudget = DIAGRAM_DOC_PAGE_BYTE_BUDGET,
): Promise<{ projectionGeneration: number; items: AttachedDiagramManifest[] }> {
  const boundedIds = [...new Set(ids.filter((id) => typeof id === 'string' && id.length > 0))].slice(0, 500)
  const [rows, generation] = await Promise.all([
    boundedIds.length
      ? db.query<DiagramCacheRow>(
        `${DIAGRAM_CACHE_ROWS_BY_IDS_SQL} ORDER BY id`, [key.landscapeId, key.versionId, boundedIds],
      ).then((result) => result.rows)
      : Promise.resolve([]),
    db.query<{ projected_generation: string | number }>(
      `SELECT projected_generation FROM read_model_projection_state
       WHERE landscape_id = $1 AND version_id = $2`,
      [key.landscapeId, key.versionId],
    ),
  ])
  return {
    projectionGeneration: Number(generation.rows[0]?.projected_generation ?? 0),
    // Every id named comes back (a missing id reads as a deletion); the
    // documents past the budget come back `docDeferred`, asked for again alone.
    items: docs
      ? await attachDiagramDocs(rows.map(diagramCacheManifestFromRow), docs, docByteBudget, 'defer')
      : rows.map(diagramCacheManifestFromRow),
  }
}

/** The diagrams whose manifest references any of these ids. `deleteObjects`
 * and `deleteConnections` rewrite exactly those manifests (`object_ids`,
 * `data.connectionIds`), so a pass that deletes must digest them too. Empty
 * input costs no query: most passes delete nothing. */
export async function diagramIdsReferencing(
  db: Queryable,
  key: WorkspaceKey,
  objectIds: readonly string[],
  connectionIds: readonly string[],
): Promise<string[]> {
  if (!objectIds.length && !connectionIds.length) return []
  const { rows } = await db.query<{ id: string }>(
    `SELECT id FROM ro_diagrams
     WHERE landscape_id = $1 AND version_id = $2
       AND (object_ids && $3::text[] OR COALESCE(data->'connectionIds', '[]'::jsonb) ?| $4::text[])`,
    [key.landscapeId, key.versionId, [...objectIds], [...connectionIds]],
  )
  return rows.map((row) => row.id)
}

/** Run `write` through `tx` and return what it did to the served manifests of
 * `candidates` (evaluated before the write when a function). */
export function servedDiagramRowsChangedBy(
  tx: Queryable,
  key: WorkspaceKey,
  candidates: readonly string[] | (() => Promise<readonly string[]>),
  write: () => Promise<void>,
): Promise<ServedRowChanges> {
  return servedRowsChangedBy(tx, key, DIAGRAM_CACHE_ROWS_BY_IDS_SQL, candidates, write)
}

/**
 * Where a page's DiagramDocs come from (`include=docs`). Built per request by
 * the route (`server/src/index.ts`).
 */
export interface DiagramDocSource {
  /** Of these document ids, those CLAIMED by the workspace being served
   * (`automerge_document_workspace`) — the sync gate's own rule. A `docUrl`
   * is copied from a client-written registry, so it is never trusted alone:
   * an unclaimed id is served WITHOUT its bytes. */
  claimed(documentIds: readonly string[]): Promise<ReadonlySet<string>>
  /** The stored bytes of one document, or null when storage holds none. */
  load(documentId: string): Promise<Uint8Array | null>
  /** True once the request is gone: stop loading for nobody. */
  aborted?(): boolean
}

/** A page stops LOADING DiagramDocs once it carries this many bytes (before
 * base64): the budget bounds the work and the memory, not only the response.
 * At least one diagram is always attached, so a page never stalls. */
export const DIAGRAM_DOC_PAGE_BYTE_BUDGET = 8 * 1024 * 1024
/** Loads in flight for ONE request (each also takes a process-wide permit). */
const DIAGRAM_DOC_REQUEST_WINDOW = 4
/** Loads in flight for the whole PROCESS, every request together. The
 * primary pool has 7 free clients (`automergeStorage.ts`, the pool budget) and
 * adapter reads take no write permit: this is the bound a download's reads
 * get, so two users pressing "available offline" cannot starve the sync path
 *. */
export const DIAGRAM_DOC_PROCESS_PERMITS = 2

/** A tiny FIFO semaphore: `run` waits for a permit, always gives it back. */
export function createLoadGate(permits: number): <T>(work: () => Promise<T>) => Promise<T> {
  let free = permits
  const waiting: Array<() => void> = []
  return async <T>(work: () => Promise<T>): Promise<T> => {
    if (free > 0) free -= 1
    else await new Promise<void>((resolve) => waiting.push(resolve))
    try {
      return await work()
    } finally {
      const next = waiting.shift()
      if (next) next()
      else free += 1
    }
  }
}

export const diagramDocLoadGate = createLoadGate(DIAGRAM_DOC_PROCESS_PERMITS)

export class DiagramDocRequestClosedError extends Error {
  constructor() {
    super('the request closed while its DiagramDocs were loading')
    this.name = 'DiagramDocRequestClosedError'
  }
}

/** The document id of an `automerge:` URL, or null for anything else. */
export function diagramDocumentIdOf(docUrl: string): string | null {
  const match = /^automerge:([1-9A-HJ-NP-Za-km-z]+)$/.exec(docUrl.split('#')[0] ?? '')
  return match ? match[1] : null
}

/** The bytes automerge-repo would load for this document: every snapshot
 * chunk, then every incremental chunk (`StorageSubsystem.loadDocData`'s
 * order), concatenated. Sync states are protocol bookkeeping, not content. */
export function concatDocumentChunks(chunks: ReadonlyArray<{ key: readonly string[]; data?: Uint8Array }>): Uint8Array | null {
  const ordered = [
    ...chunks.filter((chunk) => chunk.key[1] === 'snapshot'),
    ...chunks.filter((chunk) => chunk.key[1] === 'incremental'),
  ].filter((chunk): chunk is { key: readonly string[]; data: Uint8Array } => chunk.data instanceof Uint8Array && chunk.data.byteLength > 0)
  if (ordered.length === 0) return null
  const total = ordered.reduce((sum, chunk) => sum + chunk.data.byteLength, 0)
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of ordered) {
    out.set(chunk.data, offset)
    offset += chunk.data.byteLength
  }
  return out
}

/** The manifests WITHOUT their DiagramDoc URLs and bytes: what a workspace
 * answered from another's rows (a sparse draft from its base) may carry. */
export function withoutDocumentUrls<T extends DiagramCacheManifest & { doc?: string; docDeferred?: true }>(items: readonly T[]): T[] {
  return items.map(({ docUrl: _docUrl, doc: _doc, docDeferred: _deferred, ...rest }) => rest as T)
}

export type AttachedDiagramManifest = DiagramCacheManifest & {
  /** The DiagramDoc's stored bytes, base64. */
  doc?: string
  /** By-ids only: the byte budget was reached before this diagram's document;
   * ask for it again (alone). Never a deletion. */
  docDeferred?: true
}

/**
 * the DiagramDoc CONTENT of each manifest, in order.
 *
 * - `cut` (the page feed): the page ENDS where the budget is reached — the
 *   next page resumes at the first diagram left out.
 * - `defer` (by-ids): every manifest is returned (a missing id would read as a
 *   deletion); those past the budget carry `docDeferred` instead of bytes.
 *
 * Loads go in page order through a window of `DIAGRAM_DOC_REQUEST_WINDOW`, each
 * under the process-wide gate, and none is STARTED once the budget is reached.
 * A diagram whose document is not stored (a version copy's lazy DiagramDoc not
 * yet forked — this read never forks) or not CLAIMED by the workspace is kept
 * without `doc`: the client counts it, the page does not fail.
 */
export async function attachDiagramDocs(
  items: readonly DiagramCacheManifest[],
  source: DiagramDocSource,
  byteBudget: number,
  mode: 'cut' | 'defer',
): Promise<AttachedDiagramManifest[]> {
  const ids = items.map((item) => (item.docUrl ? diagramDocumentIdOf(item.docUrl) : null))
  const claimed = await source.claimed(ids.filter((id): id is string => id !== null))
  const out: AttachedDiagramManifest[] = []
  let bytes = 0
  let index = 0
  while (index < items.length) {
    if (out.length > 0 && bytes >= byteBudget) break
    if (source.aborted?.()) throw new DiagramDocRequestClosedError()
    const window = items.slice(index, index + DIAGRAM_DOC_REQUEST_WINDOW)
    const loaded = await Promise.all(window.map((_, offset) => {
      const id = ids[index + offset]
      return id && claimed.has(id) ? diagramDocLoadGate(() => source.load(id)) : Promise.resolve(null)
    }))
    let cut = false
    for (let offset = 0; offset < window.length; offset += 1) {
      const doc = loaded[offset]
      if (out.length > 0 && doc && bytes + doc.byteLength > byteBudget) {
        cut = true
        break
      }
      bytes += doc?.byteLength ?? 0
      out.push(doc ? { ...window[offset], doc: Buffer.from(doc).toString('base64') } : { ...window[offset] })
    }
    index += window.length
    if (cut) break
  }
  if (mode === 'cut') return out
  // `defer`: every manifest the caller named comes back.
  return [
    ...out,
    ...items.slice(out.length).map((item): AttachedDiagramManifest => (
      item.docUrl && claimed.has(diagramDocumentIdOf(item.docUrl) ?? '') ? { ...item, docDeferred: true } : { ...item }
    )),
  ]
}


/**
 * Small, cursor-paged diagram composition feed used by an explicit complete
 * offline download. Objects, groups and connections live once in their
 * normalized IndexedDB stores; each manifest adds the diagram's list metadata
 * and, when `docs` is given (`include=docs`), its DiagramDoc.
 */
export async function roDiagramCachePage(
  db: Queryable,
  key: WorkspaceKey,
  opts: { after?: string | null; limit?: number; docs?: DiagramDocSource; docByteBudget?: number } = {},
): Promise<{
  projectionGeneration: number
  items: Array<DiagramCacheManifest & { doc?: string }>
  nextCursor: string | null
  total?: number
}> {
  const limit = Math.min(500, Math.max(1, Number.isFinite(opts.limit) ? Math.floor(opts.limit!) : 500))
  const queryHash = readModelQueryHash({
    kind: 'diagram-cache', landscapeId: key.landscapeId, versionId: key.versionId,
  })
  const after = opts.after
    ? decodeReadModelCursor<DiagramCacheCursor>(opts.after, { kind: 'diagram-cache', queryHash })
    : null
  if (after && typeof after.id !== 'string') throw new ReadModelCursorError('Invalid diagram-cache cursor')

  const params: unknown[] = [key.landscapeId, key.versionId]
  const afterSql = after ? 'AND id > $3' : ''
  if (after) params.push(after.id)
  params.push(limit + 1)
  const [pageResult, generationResult, totalResult] = await Promise.all([
    db.query<DiagramCacheRow>(
      `SELECT ${DIAGRAM_CACHE_COLUMNS}
       FROM ro_diagrams
       WHERE landscape_id = $1 AND version_id = $2 ${afterSql}
       ORDER BY id
       LIMIT $${params.length}`,
      params,
    ),
    db.query<{ projected_generation: string | number }>(
      `SELECT projected_generation FROM read_model_projection_state
       WHERE landscape_id = $1 AND version_id = $2`,
      [key.landscapeId, key.versionId],
    ),
    after
      ? Promise.resolve(null)
      : db.query<{ total: string | number }>(
        `SELECT count(*) AS total FROM ro_diagrams
         WHERE landscape_id = $1 AND version_id = $2`,
        [key.landscapeId, key.versionId],
      ),
  ])

  let items: Array<DiagramCacheManifest & { doc?: string }> = pageResult.rows.slice(0, limit).map(diagramCacheManifestFromRow)
  let more = pageResult.rows.length > limit
  if (opts.docs) {
    const attached = await attachDiagramDocs(items, opts.docs, opts.docByteBudget ?? DIAGRAM_DOC_PAGE_BYTE_BUDGET, 'cut')
    // A page cut by the byte budget resumes at the first diagram it left out.
    if (attached.length < items.length) more = true
    items = attached
  }
  const last = items.at(-1)
  return {
    projectionGeneration: Number(generationResult.rows[0]?.projected_generation ?? 0),
    items,
    nextCursor: more && last
      ? encodeReadModelCursor({ kind: 'diagram-cache', queryHash, id: last.diagramId })
      : null,
    ...(totalResult ? { total: Number(totalResult.rows[0]?.total ?? 0) } : {}),
  }
}
