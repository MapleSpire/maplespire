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
 * the summary version copy — THE FORK OF A COPY'S LAZY DIAGRAMDOC, wherever it is first read.
 *
 * A summary copy publishes its DiagramDocs LAZY (`versionCopy.ts`): the
 * copy's registries name ids that hold no chunk of their own, the source's
 * chunks pinned at the copy's request standing in for them. Before this
 * module only the `diagram-meta` route forked one, and every other reader —
 * the client export, a diagram duplicated through the registry, the AI model
 * operations, any `repo.find` — found the document unavailable.
 *
 * So the fork is the STORAGE's: the sync server's adapter
 * (`PostgresStorageAdapter`, `forkLazyCopyDocuments`, set by
 * `syncServerStorageAdapterOptions`) calls `forkLazyCopyDocument` when a
 * content load of a document finds NO row and the ledger says the id is a
 * copy's lazy DiagramDoc; it then reads the rows the fork just wrote. Every
 * reader goes through that load, a peer's request included (the server
 * answers a sync request from its repo, which loads from this adapter).
 *
 * WHAT A FORK WRITES, in one transaction serialised on the ledger row
 * (`FOR UPDATE`): the pinned chunks under the copy's id, byte for byte (a
 * snapshot and incrementals keep their names: `<id>/<kind>/<hash>`), so the
 * document is its source's AT THE REQUEST with its whole history (its
 * checkpoints' heads stay valid); or, for a lazy document the source never
 * stored at the request (no pin), a one-change document built from the
 * copy's own registry row (`diagramDocFromRow`); then the ledger row
 * `materialized`, the pins and kept bytes released, and a revision queued for
 * the copy's static projector — exactly what an adapter save queues — so the
 * arrival is projected and certified like any other.
 *
 * NOT FENCED by the storage lease, and why that is safe: exactly ONE fork of
 * a document commits — the ledger row is locked `FOR UPDATE` and a fork only
 * proceeds from `lazy` — so a stale cell that forks first writes what the
 * owner would have, and the owner then finds `materialized` and re-reads. The
 * pinned path's rows are a function of the ledger (same keys, same bytes);
 * the pin-less path's are not (`A.from` takes a random actor and the clock),
 * which is harmless only because of that single commit.
 *
 * A load that reads empty while a fork is in flight probes the ledger, waits
 * for the fork on its row lock (or sees `materialized`), and re-reads: no
 * reader answers the empty read of a document another reader is forking.
 *
 * A LOST pin (resolving in neither the storage nor the kept chunks) is never
 * forked into a partial document: the load returns nothing, the document
 * reads unavailable, and fsck (`document-present`) and the backup census name
 * it.
 *
 * The cold build and the copy job read through `versionCopyAwareStorage`
 * (read-only) instead: a WITNESS never forks.
 */

import * as A from '@automerge/automerge'
import { createHash } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import { spreadRoutes } from '../routeFields.js'
import type { Queryable } from './types.js'

export type LazyForkOutcome = 'forked' | 'not-lazy' | 'lost'

/** A DiagramDoc built from a registry/`ro_diagrams` row (the shape
 * `draft/sparse.ts` builds a sparse clone with). */
export function diagramDocFromRow(row: Record<string, unknown>): Record<string, unknown> {
  const { id, docUrl, shapeCount, ...body } = JSON.parse(JSON.stringify(row)) as Record<string, unknown>
  void id
  void docUrl
  void shapeCount
  const map = (value: unknown) => value && typeof value === 'object' && !Array.isArray(value) ? value : {}
  return spreadRoutes({
    ...body,
    objectIds: Array.isArray(body.objectIds) ? body.objectIds : [],
    connectionIds: Array.isArray(body.connectionIds) ? body.connectionIds : [],
    groupIds: Array.isArray(body.groupIds) ? body.groupIds : [],
    layouts: map(body.layouts),
    flows: map(body.flows),
    comments: map(body.comments),
    checkpoints: Array.isArray(body.checkpoints) ? body.checkpoints : [],
  })
}

const isMissingRelation = (error: unknown): boolean => (error as { code?: string } | null)?.code === '42P01'

/** Runs `work` on a client the caller lends: the adapter's bounded write
 * path (`withBoundedClient`: its permit gate and its one transient retry), or
 * a plain pool's. `work` opens and ends its own transaction and may run twice
 * (the retry): it re-reads the ledger under its row lock each time. */
export type ForkClientRunner = <T>(work: (client: PoolClient) => Promise<T>) => Promise<T>

/** A plain pool's runner (the `diagram-meta` route, tests). The client is
 * destroyed after a failure — one whose BEGIN or ROLLBACK failed is not one
 * to hand the next borrower — and returned otherwise. */
export const poolForkRunner = (db: Pool): ForkClientRunner => async (work) => {
  const client = await db.connect()
  let releaseWith: Error | undefined
  try {
    return await work(client)
  } catch (error) {
    releaseWith = error instanceof Error ? error : new Error(String(error))
    throw error
  } finally {
    client.release(releaseWith)
  }
}

export type CopyLedgerState = 'lazy' | 'materialized'

/** The ledger's word on `documentId`: a copy's DiagramDoc still `lazy`, one
 * already `materialized` (forked), or `null` (not a copy's DiagramDoc, or a
 * database without the copy tables). One probe on the `copy_document_id`
 * unique index. */
export async function copyLedgerState(probeDb: Queryable, documentId: string): Promise<CopyLedgerState | null> {
  try {
    const { rows } = await probeDb.query<{ state: string }>(
      `SELECT state FROM read_model_version_copy_documents
        WHERE copy_document_id = $1 AND state IN ('lazy', 'materialized')`,
      [documentId],
    )
    const state = rows[0]?.state
    return state === 'lazy' || state === 'materialized' ? state : null
  } catch (error) {
    if (isMissingRelation(error)) return null
    throw error
  }
}

/**
 * Fork `documentId` if it is a copy's lazy DiagramDoc (see the module
 * header). `probeDb` answers the cheap question first — the adapter passes its
 * READ pool, so an empty load of an ordinary document never borrows the write
 * pool — and `run` lends the client the fork writes on.
 *
 * `'forked'` also when the ledger says `materialized` already, WITHOUT a
 * transaction: another reader's fork committed between the caller's empty
 * read and this probe, and its rows are there to re-read (review round 3: the
 * probe used to filter `lazy` only, and the loser of that race answered its
 * empty read — the document unavailable in that repo for good).
 */
export async function forkLazyCopyDocument(
  probeDb: Queryable,
  documentId: string,
  run: ForkClientRunner = poolForkRunner(probeDb as Pool),
): Promise<LazyForkOutcome> {
  const state = await copyLedgerState(probeDb, documentId)
  if (state === null) return 'not-lazy'
  if (state === 'materialized') return 'forked'
  const work = async (client: PoolClient): Promise<LazyForkOutcome> => {
    await client.query('BEGIN')
    try {
      const outcome = await forkInTransaction(client, documentId)
      await client.query(outcome === 'forked' ? 'COMMIT' : 'ROLLBACK')
      return outcome
    } catch (error) {
      // The ORIGINAL error is the one rethrown — the runner's retry and its
      // poison decision read its code. A ROLLBACK that fails too means a
      // broken connection, which pg-pool never hands out again.
      await client.query('ROLLBACK').catch(() => undefined)
      throw error
    }
  }
  // A DEADLOCK is retried (review round 3b, executed by the locks lens): the
  // pinned rows are locked in key order, but a source delete is not —
  // compaction deletes in its array's order — so a delete holding a high key
  // and wanting a low one deadlocks with a fork holding the low one, and
  // Postgres aborts the fork (40P01). The delete then commits and its trigger
  // keeps the bytes; the retry reads them. `work` re-reads the ledger under
  // its row lock, so a re-run after a lost COMMIT answer finds `materialized`.
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await run(work)
    } catch (error) {
      if (attempt >= FORK_ATTEMPTS || !FORK_RETRY_CODES.has((error as { code?: string } | null)?.code ?? '')) throw error
    }
  }
}

/** Deadlock and serialization failure: the fork's transaction lost a lock
 * race and nothing of it committed. */
const FORK_RETRY_CODES = new Set(['40P01', '40001'])
const FORK_ATTEMPTS = 4

async function forkInTransaction(client: PoolClient, documentId: string): Promise<LazyForkOutcome> {
  const { rows } = await client.query<{ landscape_id: string; version_id: string; source_document_id: string; state: string }>(
    `SELECT landscape_id, version_id, source_document_id, state
       FROM read_model_version_copy_documents WHERE copy_document_id = $1 FOR UPDATE`,
    [documentId],
  )
  const row = rows[0]
  if (!row) return 'not-lazy'
  // Forked by a concurrent reader while this one waited on the row lock (a
  // repo loads a document's snapshots and incrementals AT ONCE, so the two
  // loads of one reader race too): its rows are committed — 'forked', so the
  // caller re-reads them rather than answering the empty load it started with.
  if (row.state === 'materialized') return 'forked'
  if (row.state !== 'lazy') return 'not-lazy'
  const params = [row.landscape_id, row.version_id, row.source_document_id]
  // The pinned SOURCE chunks locked (KEY SHARE) FIRST (review round 3): no
  // source compaction can delete one until this commits. Without it, a delete
  // racing the release below saw the still-uncommitted pins, and its trigger
  // kept bytes no pin names any more — an orphan nothing ever frees. Now it
  // waits, then (a fresh snapshot per trigger statement) sees no pin and keeps
  // nothing. A chunk deleted BEFORE this lock is in the kept table already.
  await client.query(
    `SELECT 1 FROM automerge_storage stored
       JOIN read_model_version_copy_pins pin ON pin.key = stored.key
      WHERE pin.landscape_id = $1 AND pin.version_id = $2 AND pin.source_document_id = $3
      ORDER BY stored.key
        FOR KEY SHARE OF stored`,
    params,
  )
  const { rows: pins } = await client.query<{ key: string; resolved: boolean }>(
    `SELECT pin.key,
            (EXISTS (SELECT 1 FROM automerge_storage stored WHERE stored.key = pin.key)
             OR EXISTS (SELECT 1 FROM read_model_version_copy_chunks kept
                         WHERE kept.landscape_id = pin.landscape_id AND kept.version_id = pin.version_id
                           AND kept.key = pin.key)) AS resolved
       FROM read_model_version_copy_pins pin
      WHERE pin.landscape_id = $1 AND pin.version_id = $2 AND pin.source_document_id = $3`,
    params,
  )
  if (pins.some((pin) => !pin.resolved)) return 'lost'
  if (pins.length) {
    // Byte for byte, keys renamed `<copy id>/<kind>/<hash>` — a carried pin
    // (a copy of a copy) names its ORIGINAL source's document, so the key is
    // rebuilt from its kind and hash, not from a prefix length.
    await client.query(
      `INSERT INTO automerge_storage (key, data)
       SELECT $4 || '/' || split_part(pin.key, '/', 2) || '/' || split_part(pin.key, '/', 3),
              COALESCE(stored.data, kept.data)
         FROM read_model_version_copy_pins pin
         LEFT JOIN automerge_storage stored ON stored.key = pin.key
         LEFT JOIN read_model_version_copy_chunks kept
           ON kept.landscape_id = pin.landscape_id AND kept.version_id = pin.version_id AND kept.key = pin.key
        WHERE pin.landscape_id = $1 AND pin.version_id = $2 AND pin.source_document_id = $3
          AND split_part(pin.key, '/', 2) IN ('snapshot', 'incremental')
       ON CONFLICT (key) DO NOTHING`,
      [...params, documentId],
    )
  } else {
    // NO PIN: the source had not stored this DiagramDoc at the request (a
    // registry entry ahead of its document). The copy's registry row is all
    // the request instant knew of it.
    const { rows: registry } = await client.query<{ data: Record<string, unknown> }>(
      `SELECT data FROM ro_diagrams WHERE landscape_id = $1 AND version_id = $2
          AND replace(COALESCE(data->>'docUrl', ''), 'automerge:', '') = $3 LIMIT 1`,
      [row.landscape_id, row.version_id, documentId],
    )
    if (!registry[0]) return 'lost'
    const doc = A.from(diagramDocFromRow(registry[0].data))
    try {
      const hash = createHash('sha256').update(Buffer.from(A.getHeads(doc).join(''), 'utf8')).digest('hex')
      await client.query(
        `INSERT INTO automerge_storage (key, data) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING`,
        [`${documentId}/snapshot/${hash}`, Buffer.from(A.save(doc))],
      )
    } finally {
      A.free(doc)
    }
  }
  await client.query(
    `UPDATE read_model_version_copy_documents SET state = 'materialized'
      WHERE landscape_id = $1 AND version_id = $2 AND source_document_id = $3`,
    params,
  )
  await client.query(
    `DELETE FROM read_model_version_copy_chunks kept
      USING read_model_version_copy_pins pin
      WHERE pin.landscape_id = $1 AND pin.version_id = $2 AND pin.source_document_id = $3
        AND kept.landscape_id = pin.landscape_id AND kept.version_id = pin.version_id AND kept.key = pin.key`,
    params,
  )
  await client.query(
    `DELETE FROM read_model_version_copy_pins
      WHERE landscape_id = $1 AND version_id = $2 AND source_document_id = $3`,
    params,
  )
  // The arrival owed to the copy's static projector, as an adapter save
  // queues it (`automergeStorage.ts`, `readModelQueueCte`).
  await client.query(
    `INSERT INTO read_model_static_document_queue (landscape_id, version_id, document_id, revision, projected_revision, enqueued_at)
     SELECT document.landscape_id, document.version_id, document.document_id, 1, 0, now()
       FROM read_model_static_documents document
      WHERE document.landscape_id = $1 AND document.version_id = $2 AND document.document_id = $3
     ON CONFLICT (landscape_id, version_id, document_id) DO UPDATE SET
       revision = read_model_static_document_queue.revision + 1, enqueued_at = now()`,
    [row.landscape_id, row.version_id, documentId],
  )
  return 'forked'
}
