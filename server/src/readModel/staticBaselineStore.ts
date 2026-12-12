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

import type { OverlayCollection } from './overlayHistoryProtocol.js'
import type { WorkspaceKey } from './projector.js'
import type { Queryable } from './types.js'

/**
 * the static-plane ageing work — the COMPLETE static baseline of a summary
 * workspace (`read_model_static_baseline_entities`, schema.ts): every entity
 * its base documents hold (seeded, `staticBaselineSeed.ts`), and, once a
 * compaction exists, the values it folds OUT of the listed overlay chain.
 *
 * THE RISK IT CLOSES FIRST. The static projector never opens a base
 * document, so before this an entity of the frozen baseline that lost its
 * last listed overlay holder without a tombstone had "no winner" and its row
 * was DELETED. Now: SEEDED, it is served from this table; UNSEEDED (marked
 * before the static-plane ageing work step 2, or between a mark and its seed), the row is KEPT and
 * the event logged (`withStaticBaselineFallback`).
 *
 * WHY A TABLE. The static projector serves `baseline + last-wins(listed
 * overlay segments)`, and it holds every listed segment's snapshot in memory
 * (`StaticOverlayState`): measured ~3.2 KiB per listed entry, 1.5 GiB per
 * workspace at three years of the high stream. Folding the sealed products into the baseline means
 * taking them OFF the list, so that memory is freed. But the list is also the
 * FALLBACK: an entity that loses every listed holder without a tombstone is
 * served by the older listed segment that still holds it. Take that segment
 * off the list and the fallback is gone — `updateStaticOverlaySegment` finds
 * no winner and the row is DELETED (the hazard `overlayChainFold.ts` names
 * for `compactOverlay`). This table is where that older value goes, read only
 * on the rare paths that need it, never held in memory.
 *
 * READERS (each consults the overlay first and this table only for an id no
 * listed segment holds, and not for an id tombstoned in the ModelMeta FACT
 * set the pass holds — see `withStaticBaselineFallback` for the window):
 *  - the projector's "no winner" (`StaticDeltaProjector`, the overlay
 *    publish): the row takes this value instead of being deleted;
 *  - the historical forward (`forwardHistoricalOverlay`): the CURRENT side of
 *    the three-way merge, so a late write on a folded segment does not
 *    overwrite a newer folded field (the field-merge rule, extended to the baseline);
 *  - the forward of a head an ORDINARY rotation retired: the oldest layer of its "served
 *    elsewhere".
 * The table is keyed by INNER id; the forwards translate map keys.
 *
 * NOT READERS YET, owed before the writer exists (design note §5):
 * un-tombstoning in the ModelMeta pass (it rebuilds the effective state from
 * listed segments only, so an un-deleted folded entity would not come back);
 * the fenced forward and the static epoch forwarder, which read the Automerge
 * BASE SHARDS as their baseline (the compaction must rewrite them); and the
 * the static cold build cold build, the independent witness, which reads base shards too.
 *
 * WRITERS: the SEED (`seedStaticBaseline`: promotion, version copy,
 * performance seed, and the queued backfill), under its own advisory lock,
 * outside the projection mutex — consistent because it writes only base
 * values of frozen documents, and a projector reading a half-written seed
 * either finds the base value or keeps the row (a forced reseed of a table that
 * `differs` may still serve one of its wrong values until it seals); and, at a later step, the
 * baseline compaction, which owes the mutex contract below. Witnessed by
 * `witnessStaticBaseline` (fsck `static-baseline-complete`). Design note
 * an internal measurement record.
 */

export interface StaticBaselineEntity {
  readonly entityId: string
  readonly data: Record<string, unknown>
}

/** The rows for `entityIds` (missing ids are absent from the map). One query;
 * an empty id list issues none. */
export async function readStaticBaselineEntities(
  db: Queryable,
  key: WorkspaceKey,
  collection: OverlayCollection,
  entityIds: Iterable<string>,
): Promise<Map<string, Record<string, unknown>>> {
  const ids = [...new Set(entityIds)]
  if (!ids.length) return new Map()
  const { rows } = await db.query<{ entity_id: string; data: Record<string, unknown> }>(
    `SELECT entity_id, data
     FROM read_model_static_baseline_entities
     WHERE landscape_id = $1 AND version_id = $2 AND collection = $3
       AND entity_id = ANY($4::text[])`,
    [key.landscapeId, key.versionId, collection, ids],
  )
  return new Map(rows.map((row) => [row.entity_id, row.data]))
}

/** The MERGE BASES for `entityIds`: the value the seed wrote (`seed_data`,
 * schema.ts), not the served value a compaction may have rewritten since
 *. An id with no row, or a row a compaction added, is
 * absent. One query; an empty id list issues none. */
export async function readStaticBaselineMergeBases(
  db: Queryable,
  key: WorkspaceKey,
  collection: OverlayCollection,
  entityIds: Iterable<string>,
): Promise<Map<string, Record<string, unknown>>> {
  const ids = [...new Set(entityIds)]
  if (!ids.length) return new Map()
  const { rows } = await db.query<{ entity_id: string; base: Record<string, unknown> | null }>(
    `SELECT entity_id, CASE WHEN seed_data IS NULL THEN data
                            WHEN jsonb_typeof(seed_data) = 'null' THEN NULL
                            ELSE seed_data END AS base
     FROM read_model_static_baseline_entities
     WHERE landscape_id = $1 AND version_id = $2 AND collection = $3
       AND entity_id = ANY($4::text[])`,
    [key.landscapeId, key.versionId, collection, ids],
  )
  return new Map(rows.filter((row) => row.base !== null).map((row) => [row.entity_id, row.base!]))
}

/** What an overlay publish writes to the `ro_*` rows: the upserts and the
 * deletes it computed, after the baseline fallback below. */
export interface StaticBaselineRowWrites<T> {
  readonly upserts: T[]
  readonly deleteIds: string[]
}

/**
 * The projector's "no winner": `deleteIds` are the inner ids no listed overlay
 * segment holds any more. An id that is not tombstoned and has a baseline row
 * is UPSERTED with that row's value instead of deleted — the value an older
 * listed segment would have supplied before the compaction took it off the
 * list. An id in `tombstones` stays deleted; an id with no row stays deleted
 * (nothing is invented); a row whose `data` is not a plain object is treated
 * as absent and logged (`read_model.static_baseline_row_malformed`), so one
 * bad row cannot fail every retry of the publish.
 *
 * `tombstones` is the ModelMeta FACT set the projector holds when the
 * publish plans (re-read under the mutex, architect lens N3). A delete whose
 * ModelMeta pass has not run yet is not in it: a client delete that empties
 * the overlay entry and tombstones the id in ModelMeta (two documents) can
 * have its overlay pass commit first, and the baseline value is served until
 * the ModelMeta pass deletes the row — exactly as an older listed segment
 * served it before a compaction (correctness lens NB-3: not a regression, and
 * not "never"; the change feed sees an upsert then a delete). Through the projector the
 * filter is also defensive: its effective state never holds a tombstoned
 * key, so its `deleteIds` normally carry none (unit-tested directly).
 *
 * Called inside the publish's transaction, under the projection mutex. The
 * baseline read here is consistent with the rows only if its WRITER takes
 * the same mutex — a contract on the compaction, not
 * enforced here. No query unless some delete is not in `tombstones`.
 */
export async function withStaticBaselineFallback<T extends { id: string }>(
  tx: Queryable,
  key: WorkspaceKey,
  collection: OverlayCollection,
  upserts: T[],
  deleteIds: string[],
  tombstones: ReadonlySet<string>,
): Promise<StaticBaselineRowWrites<T>> {
  const candidates = deleteIds.filter((id) => !tombstones.has(id))
  if (!candidates.length) return { upserts, deleteIds }
  const { baseline, unseeded } = await readStaticBaselineFallback(tx, key, collection, candidates)
  const restored = candidates.filter((id) => {
    const data = baseline.get(id)
    if (data === undefined) return false
    if (data !== null && typeof data === 'object' && !Array.isArray(data)) return true
    console.warn(JSON.stringify({
      event: 'read_model.static_baseline_row_malformed',
      workspace: `${key.landscapeId}/${key.versionId}`,
      collection,
      entityId: id,
    }))
    return false
  })
  const restoredSet = new Set(restored)
  const unresolved = candidates.filter((id) => !restoredSet.has(id))
  // no row proves "the base documents do not hold it" only once the
  // table is COMPLETE. Unseeded, the delete is not provably right, so the row
  // is KEPT — the last value served — and said, never silently dropped.
  const kept = unresolved.length && unseeded ? new Set(unresolved) : new Set<string>()
  if (kept.size) {
    console.warn(JSON.stringify({
      event: 'read_model.static_baseline_unseeded_delete_kept',
      workspace: `${key.landscapeId}/${key.versionId}`,
      collection,
      count: kept.size,
      entityIds: [...kept].slice(0, 20),
    }))
  }
  return {
    // The row is keyed by the INNER id, which is the baseline row's key.
    upserts: [...upserts, ...restored.map((id) => ({ ...baseline.get(id)!, id }) as unknown as T)],
    deleteIds: deleteIds.filter((id) => !restoredSet.has(id) && !kept.has(id)),
  }
}

/**
 * The fallback's ONE read: the baseline rows for `ids` AND whether the
 * table is proved complete, in a single statement, so one snapshot answers
 * both (as two statements, a seed sealing between them
 * made "no row" read as proof while the row was being written, and the
 * delete stood — the loss the baseline closes).
 *
 * `unseeded` is true only when ALL hold:
 * - the table is not proved complete (no `read_model_static_baseline_seeds` row naming the
 *   CURRENT mark);
 * - the workspace owns its rows: a sparse draft (`base_version_id`) reads
 *   its base version's rows (`staticReadModelQueryWorkspaceIfPresent`), and
 *   a row kept under it would mask nothing a reader sees;
 * - its allow-list holds a base document of THIS collection: with none, the
 *   seed composes an empty baseline by construction, so "no row" already
 *   proves the delete (the overlay-only workspaces of the projector suites).
 * No static row (a demotion committed meanwhile): false, the delete stands.
 */
async function readStaticBaselineFallback(
  tx: Queryable,
  key: WorkspaceKey,
  collection: OverlayCollection,
  entityIds: readonly string[],
): Promise<{ baseline: Map<string, Record<string, unknown>>; unseeded: boolean }> {
  const { rows } = await tx.query<{ unseeded: boolean | null; entity_id: string | null; data: Record<string, unknown> | null }>(
    `WITH workspace AS (
       SELECT NOT EXISTS (SELECT 1 FROM read_model_static_baseline_seeds s
                           WHERE s.landscape_id = w.landscape_id AND s.version_id = w.version_id
                             AND s.mark = w.created_at)
              AND w.base_version_id IS NULL
              AND EXISTS (SELECT 1 FROM read_model_static_documents d
                           WHERE d.landscape_id = w.landscape_id AND d.version_id = w.version_id
                             AND d.kind = $5) AS unseeded
         FROM read_model_static_workspaces w
        WHERE w.landscape_id = $1 AND w.version_id = $2
     )
     SELECT (SELECT unseeded FROM workspace) AS unseeded, b.entity_id, b.data
       FROM (SELECT 1) AS one
       LEFT JOIN read_model_static_baseline_entities b
         ON b.landscape_id = $1 AND b.version_id = $2 AND b.collection = $3
        AND b.entity_id = ANY($4::text[])`,
    [key.landscapeId, key.versionId, collection, [...new Set(entityIds)], `${collection}-base`],
  )
  const baseline = new Map<string, Record<string, unknown>>()
  for (const row of rows) if (row.entity_id !== null) baseline.set(row.entity_id, row.data as Record<string, unknown>)
  return { baseline, unseeded: rows[0]?.unseeded === true }
}

/** Upsert baseline values (the compaction's write; the tests' fixture).
 * `entityId` is the INNER id (the rows' key), never an overlay map key: both
 * readers look it up that way. NOT ENFORCED HERE, and owed by the caller: the
 * transaction, the static plane's fence, the exclusion, and the projection
 * mutex (see `withStaticBaselineFallback`). */
export async function writeStaticBaselineEntities(
  db: Queryable,
  key: WorkspaceKey,
  collection: OverlayCollection,
  compactionId: string,
  entities: readonly StaticBaselineEntity[],
  /** The seed's guard (correctness lens N2): write only while the workspace
   * is still UNSEEDED on this mark (`created_at::text`), the static row
   * share-locked for the statement so a re-mark cannot commit in between.
   * A re-mark or a demotion makes the batch write NOTHING (returns false)
   * instead of filling the new mark's table with the old mark's values. */
  onlyOnMark?: string,
): Promise<boolean> {
  if (!entities.length) return true
  const guard = onlyOnMark === undefined ? '' : `
     WHERE EXISTS (SELECT 1 FROM read_model_static_workspaces workspace
                    WHERE workspace.landscape_id = $1 AND workspace.version_id = $2
                      AND workspace.created_at::text = $6
                      AND NOT EXISTS (SELECT 1 FROM read_model_static_baseline_seeds s
                                       WHERE s.landscape_id = $1 AND s.version_id = $2 AND s.mark = workspace.created_at)
                    FOR SHARE)`
  const { rowCount } = await db.query(
    `INSERT INTO read_model_static_baseline_entities (
       landscape_id, version_id, collection, entity_id, data, compaction_id
     )
     SELECT $1, $2, $3, entry.entity_id, entry.data, $4
     FROM jsonb_to_recordset($5::jsonb) AS entry(entity_id TEXT, data JSONB)${guard}
     ON CONFLICT (landscape_id, version_id, collection, entity_id) DO UPDATE
     SET data = EXCLUDED.data,
         compaction_id = EXCLUDED.compaction_id,
         written_at = now()`,
    [
      key.landscapeId, key.versionId, collection, compactionId,
      JSON.stringify(entities.map((entity) => ({ entity_id: entity.entityId, data: entity.data }))),
      ...(onlyOnMark === undefined ? [] : [onlyOnMark]),
    ],
  )
  return (rowCount ?? 0) > 0
}
