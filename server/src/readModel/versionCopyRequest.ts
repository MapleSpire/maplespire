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
 * the summary version copy — the REQUEST half of the asynchronous summary copy: the cut, taken
 * in one transaction without reading a document (`versionCopy.ts` holds the
 * job and the module's full account). Split from the job so the request path
 * (`landscapes.ts`, a route) imports nothing of the job's — the cold build's
 * writers stay reachable from the maintenance wiring only.
 */

import { performance } from 'node:perf_hooks'
import { randomBytes } from 'node:crypto'
import {
  generateAutomergeUrl,
  interpretAsDocumentId,
  parseAutomergeUrl,
  type BinaryDocumentId,
} from '@automerge/automerge-repo'
import type { Pool, PoolClient } from 'pg'
import { canMintBootstrapDocumentIds } from '../bootstrapMint.js'
import { mintDocumentIdBytes } from '../rbac/documentIdMint.js'
import { markStaticReadModelWorkspace } from './staticWorkspace.js'
import type { WorkspaceKey } from './projector.js'
import type { Queryable } from './types.js'

export const VERSION_COPY_JOB = 'version_copy'
export const VERSION_COPY_SOURCE = 'version-copy'
export const VERSION_COPY_PREPARING_STATUS = 'preparing'
export const VERSION_COPY_FAILED_STATUS = 'copy-failed'

export type VersionCopyMode = 'version' | 'draft'

/** The slot every copy's single due-work row carries: one row per copy. */
export const VERSION_COPY_SLOT = new Date(0)

/** The copy's one due-work row: inserted, or REOPENED when a run completed
 * it while the copy is still owed. Shared by the request and the tick. */
export async function enqueueVersionCopyWork(
  db: { query(text: string, values?: unknown[]): Promise<{ rowCount?: number | null }> },
  workspace: WorkspaceKey,
): Promise<boolean> {
  const { rowCount } = await db.query(
    `INSERT INTO maintenance_due_work (job_name, landscape_id, version_id, slot)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (job_name, landscape_id, version_id, slot) DO UPDATE
       SET completed_at = NULL, attempts = 0, claimed_by = NULL, claimed_until = NULL
       WHERE maintenance_due_work.completed_at IS NOT NULL`,
    [VERSION_COPY_JOB, workspace.landscapeId, workspace.versionId, VERSION_COPY_SLOT],
  )
  return (rowCount ?? 0) > 0
}


export interface VersionCopyRequestInput {
  landscapeId: string
  sourceVersionId: string
  label: string
  mode: VersionCopyMode
  /** The copy's version id (otherwise random): a test seam, and the id a
   * deep draft's merge recorded for its pre-merge snapshot. */
  versionId?: string
  /** Test seam: called inside each cut's transaction, after its pins are
   * read and before it commits (`cut` counts from 1). */
  onCut?: (cut: number) => Promise<void> | void
}

export interface VersionCopyRequested {
  versionId: string
  rootUrl: string
  parentVersionId: string
  kind: 'version' | 'draft'
  label: string
  status: typeof VERSION_COPY_PREPARING_STATUS
  createdAt: string
  pinnedDocuments: number
  pinnedChunks: number
  sourceGeneration: number | null
  sourceOwed: number
  /** How many cuts the request took (more than one when a concurrent delete
   * holed a cut: `requestVersionCopy`). */
  cuts: number
  durationMs: number
}

const newVersionId = (): string => randomBytes(12).toString('base64url')

/** A document id for the copy: workspace-bound when this process can mint
 * (the minted-orphan reaper can then attribute it), a random one otherwise —
 * the same rule as every bootstrap document (`bootstrapMint.ts`). */
export function mintCopyDocumentId(target: WorkspaceKey): string {
  if (canMintBootstrapDocumentIds()) {
    return String(interpretAsDocumentId(mintDocumentIdBytes(target) as BinaryDocumentId))
  }
  return String(parseAutomergeUrl(generateAutomergeUrl()).documentId)
}

const urlOf = (documentId: string): string => `automerge:${documentId}`

interface SourceFacts {
  rootUrl: string
  status: string
  isStatic: boolean
  baseVersionId: string | null
  orgId: string | null
  generation: number | null
  observed: number | null
  digest: unknown
}

async function sourceFacts(db: Queryable, landscapeId: string, versionId: string, lock: boolean): Promise<SourceFacts | null> {
  const { rows } = await db.query<{
    root_url: string; status: string; is_static: boolean; base_version_id: string | null
    org_id: string | null; projected: string | null; observed: string | null; digest: unknown
  }>(
    `SELECT version.root_url, version.status,
            workspace.landscape_id IS NOT NULL AS is_static, workspace.base_version_id,
            state.org_id, state.projected_generation::text AS projected,
            state.observed_generation::text AS observed, state.content_digest AS digest
       FROM versions version
       LEFT JOIN read_model_static_workspaces workspace
         ON workspace.landscape_id = version.landscape_id AND workspace.version_id = version.id
       LEFT JOIN read_model_projection_state state
         ON state.landscape_id = version.landscape_id AND state.version_id = version.id
      WHERE version.landscape_id = $1 AND version.id = $2
      ${lock ? 'FOR SHARE OF version' : ''}`,
    [landscapeId, versionId],
  )
  const row = rows[0]
  if (!row) return null
  return {
    rootUrl: row.root_url,
    status: row.status,
    isStatic: row.is_static,
    baseVersionId: row.base_version_id,
    orgId: row.org_id,
    generation: row.projected === null ? null : Number(row.projected),
    observed: row.observed === null ? null : Number(row.observed),
    digest: row.digest,
  }
}

/** Whether `requestVersionCopy` copies this source (a summary workspace that
 * owns its rows: on the static plane, not a sparse draft, active). Anything
 * else keeps its existing path (`landscapes.ts`). */
export async function isVersionCopySource(db: Queryable, landscapeId: string, versionId: string): Promise<boolean> {
  const facts = await sourceFacts(db, landscapeId, versionId, false)
  return Boolean(facts && facts.isStatic && !facts.baseVersionId && facts.status === 'active')
}

/** How many times the request re-takes a cut a concurrent delete holed. */
export const VERSION_COPY_CUT_ATTEMPTS = 5

/** The cut could not be taken whole (every attempt lost a chunk to a
 * concurrent delete) or kept failing to serialize: nothing was created. */
export class VersionCopyCutError extends Error {
  readonly status = 503
  constructor(message: string) {
    super(message)
    this.name = 'VersionCopyCutError'
  }
}

const isSerializationFailure = (error: unknown): boolean =>
  (error as { code?: string } | null)?.code === '40001' || (error as { code?: string } | null)?.code === '40P01'

interface CutCounts { documents: number; chunks: number; owed: number; generation: number | null }

/**
 * THE CUT, inside the caller's REPEATABLE READ transaction: the source's
 * documents, the keys of their chunks, and what its read model said — one
 * snapshot. Re-runnable: it replaces whatever an earlier cut of this copy
 * wrote.
 *
 * A source document that is itself a LAZY DiagramDoc of a copy (the source is
 * a published copy whose diagram nobody opened) has no chunk of its own: its
 * pins are its own ledger's, carried over key for key, and the bytes its
 * ledger already KEPT (its source deleted them) are copied with them —
 * otherwise a copy of a copy would hold nothing for every unopened diagram.
 */
async function takeCut(client: PoolClient, copy: WorkspaceKey, sourceVersionId: string): Promise<CutCounts> {
  const { landscapeId, versionId } = copy
  await client.query(`DELETE FROM read_model_version_copy_chunks WHERE landscape_id = $1 AND version_id = $2`, [landscapeId, versionId])
  await client.query(`DELETE FROM read_model_version_copy_pins WHERE landscape_id = $1 AND version_id = $2`, [landscapeId, versionId])
  await client.query(`DELETE FROM read_model_version_copy_documents WHERE landscape_id = $1 AND version_id = $2`, [landscapeId, versionId])
  const { rows: state } = await client.query<{ projected: string | null; digest: unknown; owed: string }>(
    `SELECT (SELECT projected_generation::text FROM read_model_projection_state
              WHERE landscape_id = $1 AND version_id = $2) AS projected,
            (SELECT content_digest FROM read_model_projection_state
              WHERE landscape_id = $1 AND version_id = $2) AS digest,
            (SELECT count(*)::text FROM read_model_static_document_queue
              WHERE landscape_id = $1 AND version_id = $2 AND revision > projected_revision) AS owed`,
    [landscapeId, sourceVersionId],
  )
  // The source's documents: its allow-list, and what it claims beyond it
  // (a DiagramDoc whose registry entry the projector has not registered yet
  // is claimed at creation, allow-listed one pass later).
  // a base document the static baseline
  // compaction replaced (`superseded-*-base`) is cut as `claimed`. The
  // copy carries it only if the cut's ModelMeta still NAMES it (a promoted
  // workspace cut between the fold's commit and its ModelMeta change:
  // `promoteClaimedReferences` gives it the base kind), and otherwise not at
  // all: nothing in the copy would read it.
  const { rowCount: documents } = await client.query(
    `INSERT INTO read_model_version_copy_documents (landscape_id, version_id, source_document_id, kind, entity_id)
     SELECT $1, $3, document.document_id,
            CASE WHEN document.kind IN ('superseded-object-base', 'superseded-connection-base') THEN 'claimed'
                 ELSE document.kind END,
            document.entity_id
       FROM read_model_static_documents document
      WHERE document.landscape_id = $1 AND document.version_id = $2
     UNION ALL
     SELECT $1, $3, claim.document_id, 'claimed', NULL
       FROM automerge_document_workspace claim
      WHERE claim.landscape_id = $1 AND claim.version_id = $2
        AND NOT EXISTS (
          SELECT 1 FROM read_model_static_documents document
           WHERE document.landscape_id = $1 AND document.version_id = $2
             AND document.document_id = claim.document_id)`,
    [landscapeId, sourceVersionId, versionId],
  )
  // Every content chunk key of those documents, one snapshot. LATERAL, so a
  // plan CAN probe `split_part(key, '/', 1)` per document — the planner's
  // choice, not a guarantee (a seq scan + hash join was measured with fresh
  // statistics: an internal measurement record).
  const { rowCount: own } = await client.query(
    `INSERT INTO read_model_version_copy_pins (landscape_id, version_id, source_document_id, key)
     SELECT document.landscape_id, document.version_id, document.source_document_id, chunk.key
       FROM read_model_version_copy_documents document
       CROSS JOIN LATERAL (
         SELECT stored.key FROM automerge_storage stored
          WHERE split_part(stored.key, '/', 1) = document.source_document_id
            AND split_part(stored.key, '/', 2) IN ('snapshot', 'incremental')
       ) chunk
      WHERE document.landscape_id = $1 AND document.version_id = $2`,
    [landscapeId, versionId],
  )
  // A copy of a copy: the source's own LAZY DiagramDocs, pinned through its
  // ledger (key for key) with the bytes that ledger kept.
  const { rowCount: carried } = await client.query(
    `INSERT INTO read_model_version_copy_pins (landscape_id, version_id, source_document_id, key)
     SELECT $1, $3, lazy.copy_document_id, pin.key
       FROM read_model_version_copy_documents lazy
       JOIN read_model_version_copy_pins pin
         ON pin.landscape_id = lazy.landscape_id AND pin.version_id = lazy.version_id
        AND pin.source_document_id = lazy.source_document_id
      WHERE lazy.landscape_id = $1 AND lazy.version_id = $2 AND lazy.state = 'lazy'
        AND EXISTS (SELECT 1 FROM read_model_version_copy_documents mine
                     WHERE mine.landscape_id = $1 AND mine.version_id = $3
                       AND mine.source_document_id = lazy.copy_document_id)
     ON CONFLICT DO NOTHING`,
    [landscapeId, sourceVersionId, versionId],
  )
  // EVERY PINNED CHUNK LOCKED (KEY SHARE) until the cut commits (review round
  // 2, B1: the post-commit check alone left a hole — a delete EXECUTED before
  // the cut and COMMITTED after it fired its trigger while no pin was visible,
  // and the chunk was still visible to the check). Now a delete that already
  // ran makes this wait, then fail 40001 (serialization) once it commits — the
  // cut is retried from a fresh snapshot (`retryingSerialization`); a delete
  // that runs later waits for this commit, and its trigger, whose statements
  // read committed pins, keeps the chunk. A deleter in REPEATABLE READ would
  // see none of the pins either way: none exists in `server/src`.
  await client.query(
    `SELECT count(*) FROM (
       SELECT 1 FROM read_model_version_copy_pins pin
         JOIN automerge_storage stored ON stored.key = pin.key
        WHERE pin.landscape_id = $1 AND pin.version_id = $2
        FOR KEY SHARE OF stored) locked`,
    [landscapeId, versionId],
  )
  await client.query(
    `INSERT INTO read_model_version_copy_chunks (landscape_id, version_id, key, data)
     SELECT $1, $3, kept.key, kept.data
       FROM read_model_version_copy_chunks kept
      WHERE kept.landscape_id = $1 AND kept.version_id = $2
        AND EXISTS (SELECT 1 FROM read_model_version_copy_pins pin
                     WHERE pin.landscape_id = $1 AND pin.version_id = $3 AND pin.key = kept.key)
     ON CONFLICT DO NOTHING`,
    [landscapeId, sourceVersionId, versionId],
  )
  const owed = Number(state[0]?.owed ?? 0)
  const generation = state[0]?.projected === null || state[0]?.projected === undefined ? null : Number(state[0].projected)
  await client.query(
    `UPDATE read_model_version_copies
        SET pinned_documents = $3, pinned_chunks = $4, source_owed = $5, source_generation = $6,
            source_digest = $7::jsonb, requested_at = now()
      WHERE landscape_id = $1 AND version_id = $2`,
    [landscapeId, versionId, documents ?? 0, (own ?? 0) + (carried ?? 0), owed, generation,
      state[0]?.digest === null || state[0]?.digest === undefined ? null : JSON.stringify(state[0].digest)],
  )
  return { documents: documents ?? 0, chunks: (own ?? 0) + (carried ?? 0), owed, generation }
}

/** Pins of `copy` that resolve neither in storage nor in its kept chunks. */
export async function lostPins(db: Queryable, copy: WorkspaceKey, limit = 3): Promise<string[]> {
  const { rows } = await db.query<{ key: string }>(
    `SELECT pin.key FROM read_model_version_copy_pins pin
      WHERE pin.landscape_id = $1 AND pin.version_id = $2
        AND NOT EXISTS (SELECT 1 FROM automerge_storage stored WHERE stored.key = pin.key)
        AND NOT EXISTS (SELECT 1 FROM read_model_version_copy_chunks kept
                         WHERE kept.landscape_id = pin.landscape_id AND kept.version_id = pin.version_id
                           AND kept.key = pin.key)
      LIMIT $3`,
    [copy.landscapeId, copy.versionId, limit],
  )
  return rows.map((row) => row.key)
}

async function inTransaction<T>(db: Pool, isolation: string, work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await db.connect()
  let releaseWith: Error | undefined
  try {
    await client.query(`BEGIN ISOLATION LEVEL ${isolation}`)
    try {
      const value = await work(client)
      await client.query('COMMIT')
      return value
    } catch (error) {
      await client.query('ROLLBACK').catch((rollbackError: unknown) => {
        releaseWith = rollbackError instanceof Error ? rollbackError : new Error(String(rollbackError))
      })
      throw error
    }
  } finally {
    client.release(releaseWith)
  }
}

/** Run `work` again on a serialization failure (40001) or a deadlock, a
 * bounded number of times: under REPEATABLE READ a concurrent change to a row
 * the cut locks (the source's version row) is one. */
async function retryingSerialization<T>(work: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await work()
    } catch (error) {
      if (!isSerializationFailure(error) || attempt >= VERSION_COPY_CUT_ATTEMPTS) throw error
    }
  }
}

/**
 * THE REQUEST (see the module header). Answers without reading a document:
 * its cost is the number of chunk keys of the source.
 *
 * WHY THE CUT LOCKS ITS CHUNKS, AND IS STILL VERIFIED AFTER ITS COMMIT. The
 * copy-on-delete trigger keeps a pinned chunk only for pins its deleting
 * statement can SEE — committed ones. A chunk deleted between this
 * transaction's snapshot and its commit (a compaction is exactly that: a new
 * snapshot inserted, the covered chunks deleted) was pinned and kept by
 * nothing — 15 of 15 cuts under the review's compaction loop
 *. So the cut locks every chunk it pins (`takeCut`):
 * a concurrent delete either serializes it (40001, retried) or waits for its
 * commit and is kept. The post-commit check stays as the defence in depth it
 * cost nothing to keep: a holed cut is taken again from a fresh snapshot
 * (`VERSION_COPY_CUT_ATTEMPTS` times), and the job is enqueued only once a cut
 * is whole.
 *
 * Returns null when the source is not a copy source (`isVersionCopySource`).
 */
export async function requestVersionCopy(db: Pool, input: VersionCopyRequestInput): Promise<VersionCopyRequested | null> {
  const started = performance.now()
  const versionId = input.versionId ?? newVersionId()
  const copy: WorkspaceKey = { landscapeId: input.landscapeId, versionId }
  const rootDocumentId = mintCopyDocumentId(copy)
  const label = input.label.trim() || (input.mode === 'draft' ? 'Untitled draft' : 'Untitled version')

  const created = await retryingSerialization(() => inTransaction(db, 'REPEATABLE READ', async (client) => {
    const source = await sourceFacts(client, input.landscapeId, input.sourceVersionId, true)
    if (!source || !source.isStatic || source.baseVersionId || source.status !== 'active') return null
    const baseManifest = input.mode === 'draft'
      ? JSON.stringify({
        schema: 2,
        mode: 'deep-static',
        createdAt: new Date().toISOString(),
        rootUrl: source.rootUrl,
        parentVersionId: input.sourceVersionId,
      })
      : null
    const { rows: versionRows } = await client.query<{ created_at: Date }>(
      `INSERT INTO versions (id, landscape_id, label, root_url, parent_version_id, kind, status, base_manifest)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)
       RETURNING created_at`,
      [versionId, input.landscapeId, label, urlOf(rootDocumentId), input.sourceVersionId,
        input.mode, VERSION_COPY_PREPARING_STATUS, baseManifest],
    )
    await client.query(
      `INSERT INTO read_model_version_copies (
         landscape_id, version_id, source_version_id, mode, root_document_id, org_id, phase
       ) VALUES ($1, $2, $3, $4, $5, $6, 'cutting')`,
      [input.landscapeId, versionId, input.sourceVersionId, input.mode, rootDocumentId, source.orgId],
    )
    const counts = await takeCut(client, copy, input.sourceVersionId)
    await input.onCut?.(1)
    // The copy's plane row, its allow-list holding only the root it will
    // have: the GC marks a static workspace from its claims and allow-list
    // and never reads its root (`gc.ts`), so the documents the job writes
    // and claims are marked from their first byte.
    await markStaticReadModelWorkspace(client, copy, VERSION_COPY_SOURCE, [{ documentId: rootDocumentId, kind: 'root' }])
    return { createdAt: new Date(versionRows[0]!.created_at).toISOString(), counts }
  }))
  if (!created) return null

  let counts = created.counts
  let cuts = 1
  for (;;) {
    const lost = await lostPins(db, copy)
    if (!lost.length) break
    if (cuts >= VERSION_COPY_CUT_ATTEMPTS) {
      await discardRequestedCopy(db, copy)
      throw new VersionCopyCutError(`version copy of ${input.landscapeId}/${input.sourceVersionId}: `
        + `${cuts} cut(s) each lost a chunk to a concurrent delete (${lost.join(', ')}); nothing was created`)
    }
    cuts += 1
    counts = await retryingSerialization(() => inTransaction(db, 'REPEATABLE READ', async (client) => {
      await client.query(
        `SELECT 1 FROM read_model_version_copies WHERE landscape_id = $1 AND version_id = $2 FOR NO KEY UPDATE`,
        [copy.landscapeId, copy.versionId],
      )
      const retaken = await takeCut(client, copy, input.sourceVersionId)
      await input.onCut?.(cuts)
      return retaken
    }))
  }
  // Whole: the job may run now. The due-work row and the end of `cutting` in
  // one transaction (a crash before it leaves a `cutting` copy the queue
  // re-enqueues once it is old enough, `versionCopyQueue.ts`).
  await inTransaction(db, 'READ COMMITTED', async (client) => {
    await client.query(
      `UPDATE read_model_version_copies SET phase = 'requested' WHERE landscape_id = $1 AND version_id = $2`,
      [copy.landscapeId, copy.versionId],
    )
    await enqueueVersionCopyWork(client, { landscapeId: input.landscapeId, versionId })
  })
  return {
    versionId,
    rootUrl: urlOf(rootDocumentId),
    parentVersionId: input.sourceVersionId,
    kind: input.mode,
    label,
    status: VERSION_COPY_PREPARING_STATUS,
    createdAt: created.createdAt,
    pinnedDocuments: counts.documents,
    pinnedChunks: counts.chunks,
    sourceGeneration: counts.generation,
    sourceOwed: counts.owed,
    cuts,
    durationMs: performance.now() - started,
  }
}

/** Undo a request whose cut could not be taken whole: the version row, the
 * ledger (cascading pins and kept chunks), the plane row (cascading the
 * allow-list) and the root claim. Nothing else was written. */
async function discardRequestedCopy(db: Pool, copy: WorkspaceKey): Promise<void> {
  await inTransaction(db, 'READ COMMITTED', async (client) => {
    await client.query(`DELETE FROM read_model_version_copies WHERE landscape_id = $1 AND version_id = $2`, [copy.landscapeId, copy.versionId])
    await client.query(`DELETE FROM read_model_version_copy_chunks WHERE landscape_id = $1 AND version_id = $2`, [copy.landscapeId, copy.versionId])
    await client.query(`DELETE FROM read_model_static_workspaces WHERE landscape_id = $1 AND version_id = $2`, [copy.landscapeId, copy.versionId])
    await client.query(`DELETE FROM automerge_document_workspace WHERE landscape_id = $1 AND version_id = $2`, [copy.landscapeId, copy.versionId])
    await client.query(`DELETE FROM versions WHERE landscape_id = $1 AND id = $2`, [copy.landscapeId, copy.versionId])
  })
}


/** Whether `key` is a copy still preparing (or failed): the read paths answer
 * 409 rather than serving rows that are being built. */
export async function versionCopyPending(db: Queryable, key: WorkspaceKey): Promise<string | null> {
  const { rows } = await db.query<{ state: string }>(
    `SELECT state FROM read_model_version_copies WHERE landscape_id = $1 AND version_id = $2 AND state <> 'published'`,
    [key.landscapeId, key.versionId],
  )
  return rows[0]?.state ?? null
}
