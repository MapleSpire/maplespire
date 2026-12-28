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

import type { ForwardOverride, Path } from '../modelEpochForward.js'
import type { WorkspaceKey } from './projector.js'
import type { Queryable } from './types.js'

/**
 * OVERRIDE ROWS.
 *
 * The forwarder writes, in the SAME transaction that commits a forward, one
 * row per leaf where the current epoch won ("the current epoch wins"):
 * Marie's offline value, the value that beat it, the target's heads right
 * after the forward, and the ACTORS of the late changes — so the tab that
 * made them (and only it) is offered to re-apply them.
 *
 * Resolution, by BATCH ID: the tab writes the re-apply as one edit
 * whose every change carries `{reapplyBatch: <uuid>}`, then resolves the rows
 * by that id. A crash between the two is recovered by finding the message,
 * never by comparing values (the ABA case). Undoing the batch reverts its
 * rows — re-applied or dismissed, by the same user — to `pending`. Rows are
 * pruned when their source document retires.
 */

export const OVERRIDE_STATES = ['pending', 'reapplied', 'dismissed', 'stale'] as const
export type OverrideState = (typeof OVERRIDE_STATES)[number]

const ENTITY_KIND: Record<string, string> = {
  objects: 'object', connections: 'connection', groups: 'group', domains: 'domain', tags: 'tag', decisionRecords: 'decision-record',
}

export async function ensureModelEpochOverrideSchema(db: Queryable): Promise<void> {
  await db.query(`
    CREATE TABLE IF NOT EXISTS read_model_model_epoch_overrides (
      id                        TEXT PRIMARY KEY,
      landscape_id              TEXT NOT NULL,
      version_id                TEXT NOT NULL,
      journal_id                TEXT NOT NULL,
      source_doc                TEXT NOT NULL,
      target_doc                TEXT NOT NULL,
      entity_kind               TEXT NOT NULL,
      entity_id                 TEXT,
      path                      JSONB NOT NULL,
      reason                    TEXT NOT NULL,
      late_value                JSONB,
      current_value_at_forward  JSONB,
      current_heads_at_forward  TEXT[] NOT NULL,
      late_actors               TEXT[] NOT NULL,
      state                     TEXT NOT NULL DEFAULT 'pending' CHECK (state IN (${OVERRIDE_STATES.map((s) => `'${s}'`).join(', ')})),
      batch_id                  TEXT,
      created_at                TIMESTAMPTZ NOT NULL DEFAULT now(),
      resolved_at               TIMESTAMPTZ,
      resolved_by               TEXT
    )
  `)
  await db.query(`CREATE INDEX IF NOT EXISTS idx_read_model_model_epoch_overrides_workspace
    ON read_model_model_epoch_overrides (landscape_id, version_id, state)`)
  await db.query(`CREATE INDEX IF NOT EXISTS idx_read_model_model_epoch_overrides_batch
    ON read_model_model_epoch_overrides (batch_id) WHERE batch_id IS NOT NULL`)
  // the static-plane ageing work exit (2), the dismissal rule across the prune (coordinator, 2026-12-14): the
  // PERMANENT record of her dismissals. `pruneOverridesOfRetiredSources`
  // deletes a retired source's rows at the end of the window; a `dismissed`
  // one is MOVED here by the same statement, because a server repair of an
  // edit inside a cleared entry may read her decisions only later — after
  // the grace, the next daily pass, or a static backlog — and the dismissal rule says a
  // dismissed write is never rewritten. The dismissal rule declines THAT write: it is
  // recognised by the entity, the path, the value (`value_key`, a digest of
  // the jsonb text, which is canonical) AND its author — `late_actors`, the
  // actors of the late changes, moved with the row and mapped to her user at
  // read time (`declineVerdict`). A new value, or a colleague's same value,
  // is repaired like any other; her own same value again, from any of her
  // tabs, stays declined (the recorded residual); an empty `late_actors`, or
  // an actor no user claims, means value only (declined). No user id is kept
  // here (architect lens: a permanent row would outlive her account). Growth:
  // one row per dismissed (entity, path, value); no retirement for now.
  // Dropped with the workspace (`EPOCH_WORKSPACE_USER_TABLES`).
  await db.query(`
    CREATE TABLE IF NOT EXISTS read_model_model_epoch_dismissals (
      landscape_id  TEXT NOT NULL,
      version_id    TEXT NOT NULL,
      entity_kind   TEXT NOT NULL,
      entity_id     TEXT NOT NULL,
      path          JSONB NOT NULL,
      late_value    JSONB,
      value_key     TEXT NOT NULL,
      override_id   TEXT NOT NULL,
      source_doc    TEXT NOT NULL,
      resolved_at   TIMESTAMPTZ,
      recorded_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
      late_actors   TEXT[] NOT NULL DEFAULT '{}',
      PRIMARY KEY (landscape_id, version_id, entity_kind, entity_id, path, value_key)
    )
  `)
  // The Automerge actors an AUTHENTICATED user's tabs have asked with, per
  // workspace — so a row one of her tabs (or devices) made is offered in
  // every one of them.
  await db.query(`
    CREATE TABLE IF NOT EXISTS read_model_model_epoch_override_actors (
      landscape_id  TEXT NOT NULL,
      version_id    TEXT NOT NULL,
      user_id       TEXT NOT NULL,
      actor         TEXT NOT NULL,
      seen_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (landscape_id, version_id, user_id, actor)
    )
  `)
  // The table ties a user to her
  // changes in the documents' history — her rows go with her account. A
  // foreign key, as every other per-user table (`auth/schema.ts`), added
  // once and only where the auth schema exists (a read-model-only test
  // schema has no `users`).
  await db.query(`
    DO $$
    BEGIN
      IF to_regclass(current_schema() || '.users') IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'read_model_model_epoch_override_actors_user_fk'
                           AND conrelid = (current_schema() || '.read_model_model_epoch_override_actors')::regclass) THEN
        DELETE FROM read_model_model_epoch_override_actors a WHERE NOT EXISTS (SELECT 1 FROM users u WHERE u.id = a.user_id);
        ALTER TABLE read_model_model_epoch_override_actors
          ADD CONSTRAINT read_model_model_epoch_override_actors_user_fk
          FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE;
      END IF;
    EXCEPTION WHEN duplicate_object THEN NULL; -- two processes booting at once
    END
    $$`)
}

/** The most recent actors of one user kept per workspace. */
export const USER_OVERRIDE_ACTORS_MAX = 1_024

/**
 * The actors to list a SIGNED-IN user's rows by.
 * A row is keyed by the Automerge actors of the late changes, and an actor is
 * per page load × document handle: two tabs of Marie, two devices, have
 * different ones, and each tab saw only its own actors' rows — the rule speaks of
 * MARIE's offline edits. The actors a tab asks with are recorded under the
 * user, and the user's recorded actors are added to them. For LISTING,
 * claiming an actor gains nothing a reader could not already ask for (actor
 * ids are in every document's history, and the read route is the
 * workspace's read gate). Since the static-plane ageing work exit (2) the record also steers the dismissal rule
 * (`declineVerdict`, "who wrote this"): a claim can only ADD a user to an
 * actor, which declines MORE — it never removes hers, so it can never make a
 * dismissed value come back; at worst a colleague's repair is held, which a
 * writer could do by editing the field directly.
 * Without a session (AUTH off) there is no user: only what was asked.
 *
 * BOUNDED.
 * Recorded only when `record` (the route passes it for a WRITER: a reader
 * has no rows of its own, and the GET is open to readers), and each record
 * prunes the user's actors in the workspace to the `USER_OVERRIDE_ACTORS_MAX`
 * most recent at once — before, nothing ever deleted a row and a reader
 * could grow the table without end. The table is a workspace-user table
 * (`EPOCH_WORKSPACE_USER_TABLES`: dropped with the workspace) and its rows
 * go with the user's account (a foreign key, `ON DELETE CASCADE`).
 */
export async function overrideActorsOfUser(db: Queryable, key: WorkspaceKey, userId: string, asked: readonly string[], record = true): Promise<string[]> {
  // ISOLATED —
  // the record is a convenience of a read, never its failure. A session still
  // valid for an account just deleted violates the foreign key (23503): it
  // records nothing, silently; any other fault is logged and the rows are
  // listed all the same. `db` is the pool (no transaction to poison).
  if (record && asked.length > 0) await recordOverrideActors(db, key, userId, asked).catch((error: unknown) => {
    if ((error as { code?: unknown } | null)?.code !== '23503') console.warn('epoch override actors could not be recorded', error)
  })
  const { rows } = await db.query<{ actor: string }>(
    `SELECT actor FROM read_model_model_epoch_override_actors
      WHERE landscape_id = $1 AND version_id = $2 AND user_id = $3
      ORDER BY seen_at DESC, actor LIMIT $4`,
    [key.landscapeId, key.versionId, userId, USER_OVERRIDE_ACTORS_MAX])
  return [...new Set([...asked, ...rows.map((r) => r.actor)])]
}

async function recordOverrideActors(db: Queryable, key: WorkspaceKey, userId: string, asked: readonly string[]): Promise<void> {
  await db.query(
    `INSERT INTO read_model_model_epoch_override_actors (landscape_id, version_id, user_id, actor)
     SELECT $1, $2, $3, a FROM unnest($4::text[]) AS a
     ON CONFLICT (landscape_id, version_id, user_id, actor) DO UPDATE SET seen_at = now()`,
    [key.landscapeId, key.versionId, userId, [...asked]])
  await db.query(
    `DELETE FROM read_model_model_epoch_override_actors
      WHERE landscape_id = $1 AND version_id = $2 AND user_id = $3
        AND actor NOT IN (
          SELECT actor FROM read_model_model_epoch_override_actors
           WHERE landscape_id = $1 AND version_id = $2 AND user_id = $3
           ORDER BY seen_at DESC, actor LIMIT $4)`,
    [key.landscapeId, key.versionId, userId, USER_OVERRIDE_ACTORS_MAX])
}

export interface OverrideInsert {
  journalId: string
  sourceDoc: string
  targetDoc: string
  override: ForwardOverride
  currentHeadsAtForward: string[]
  lateActors: string[]
}

/** The row id is DETERMINISTIC per (journal, target, path): a replayed
 * completion inserts nothing twice. */
export function overrideRowId(journalId: string, targetDoc: string, path: Path): string {
  return `${journalId}:${targetDoc}:${JSON.stringify(path)}`
}

export async function insertOverrides(tx: Queryable, key: WorkspaceKey, rows: readonly OverrideInsert[]): Promise<void> {
  for (const row of rows) await insertOverride(tx, key, row)
}

function insertOverride(tx: Queryable, key: WorkspaceKey, row: OverrideInsert, onConflict = 'DO NOTHING') {
  const path = row.override.target
  return tx.query(
    `INSERT INTO read_model_model_epoch_overrides
       (id, landscape_id, version_id, journal_id, source_doc, target_doc, entity_kind, entity_id, path, reason,
        late_value, current_value_at_forward, current_heads_at_forward, late_actors)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11::jsonb, $12::jsonb, $13::text[], $14::text[])
     ON CONFLICT (id) ${onConflict}`,
    [overrideRowId(row.journalId, row.targetDoc, path), key.landscapeId, key.versionId, row.journalId, row.sourceDoc, row.targetDoc,
      ENTITY_KIND[String(path[0])] ?? 'meta', path.length > 1 ? String(path[1]) : null, JSON.stringify(path), row.override.reason,
      JSON.stringify(row.override.late ?? null), JSON.stringify(row.override.current ?? null),
      row.currentHeadsAtForward, row.lateActors])
}

export interface OverrideRow {
  id: string
  entityKind: string
  entityId: string | null
  path: Path
  reason: string
  lateValue: unknown
  currentValueAtForward: unknown
  currentHeadsAtForward: string[]
  targetDoc: string
  state: OverrideState
  createdAt: Date
}

/**
 * A value kept from the older of two copies of an element
 * (`maintenance/duplicateShardRepair.ts`) is a row like any other, whose
 * journal is this prefix, the shard it was found in and a digest of the value.
 * The id of a row starts with its journal's: a tab knows it by that.
 */
export const DUPLICATE_JOURNAL = 'duplicate:'

/** The PENDING rows whose late actors intersect `actors` (the tab's own). */
export async function listOverridesForActors(db: Queryable, key: WorkspaceKey, actors: readonly string[]): Promise<OverrideRow[]> {
  return actors.length === 0 ? [] : listPending(db, key, 'late_actors && $3::text[]', [...actors])
}

/** The PENDING values kept from a duplicate, for whoever may write: who
 * typed one is seldom known here, and may be gone. */
export async function listDuplicateOverrides(db: Queryable, key: WorkspaceKey): Promise<OverrideRow[]> {
  return listPending(db, key, 'starts_with(journal_id, $3)', DUPLICATE_JOURNAL)
}

/**
 * Keep these values, each once whatever was decided of it since. An older
 * value of the same field that still waits is `stale`: the same shard holds a
 * newer one. Typed there again, it waits again: nobody decided on it.
 */
export async function insertDuplicateOverrides(tx: Queryable, key: WorkspaceKey, rows: readonly OverrideInsert[]): Promise<number> {
  let inserted = 0
  for (const row of rows) {
    const { rowCount } = await insertOverride(tx, key, row, `DO UPDATE SET state = 'pending', resolved_at = NULL, current_value_at_forward = EXCLUDED.current_value_at_forward
       WHERE read_model_model_epoch_overrides.state = 'stale'`)
    if (!rowCount) continue
    inserted += 1
    await tx.query(
      `UPDATE read_model_model_epoch_overrides SET state = 'stale', resolved_at = now()
        WHERE landscape_id = $1 AND version_id = $2 AND source_doc = $3 AND path = $4::jsonb
          AND state = 'pending' AND starts_with(journal_id, $5) AND journal_id <> $6`,
      [key.landscapeId, key.versionId, row.sourceDoc, JSON.stringify(row.override.target), DUPLICATE_JOURNAL, row.journalId])
  }
  return inserted
}

async function listPending(db: Queryable, key: WorkspaceKey, which: string, value: string | string[]): Promise<OverrideRow[]> {
  const { rows } = await db.query<{
    id: string; entity_kind: string; entity_id: string | null; path: Path; reason: string; late_value: unknown
    current_value_at_forward: unknown; current_heads_at_forward: string[]; target_doc: string; state: OverrideState; created_at: Date
  }>(
    `SELECT id, entity_kind, entity_id, path, reason, late_value, current_value_at_forward, current_heads_at_forward,
            target_doc, state, created_at
       FROM read_model_model_epoch_overrides
      WHERE landscape_id = $1 AND version_id = $2 AND state = 'pending' AND ${which}
      ORDER BY created_at, id`,
    [key.landscapeId, key.versionId, value])
  return rows.map((r) => ({
    id: r.id, entityKind: r.entity_kind, entityId: r.entity_id, path: r.path, reason: r.reason, lateValue: r.late_value,
    currentValueAtForward: r.current_value_at_forward, currentHeadsAtForward: r.current_heads_at_forward,
    targetDoc: r.target_doc, state: r.state, createdAt: r.created_at,
  }))
}

export type ResolveRequest =
  | { batchId: string; reapplied: string[]; dismissed: string[] }
  | { revert: string }

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function parseResolveRequest(body: unknown): ResolveRequest | null {
  if (!body || typeof body !== 'object') return null
  const b = body as Record<string, unknown>
  const ids = (v: unknown) => Array.isArray(v) && v.length <= 1000 && v.every((x) => typeof x === 'string' && x.length <= 512) ? v as string[] : null
  if (typeof b.revert === 'string') return UUID.test(b.revert) ? { revert: b.revert } : null
  if (typeof b.batchId !== 'string' || !UUID.test(b.batchId)) return null
  const reapplied = ids(b.reapplied ?? [])
  const dismissed = ids(b.dismissed ?? [])
  if (!reapplied || !dismissed) return null
  return { batchId: b.batchId, reapplied, dismissed }
}

/**
 * Resolve rows in ONE transaction. Both `reapplied` and `dismissed` rows take
 * the batch id (a dismissal can be undone too), so a revert
 * finds exactly them; only `pending` rows move (a second resolve of the same
 * batch is a no-op). A revert returns the batch's rows to `pending` — only
 * the rows THIS user resolved (`resolved_by`): a batch id is not a
 * credential, and another writer's resolution is not undone by naming it.
 */
export async function resolveOverrides(
  tx: Queryable, key: WorkspaceKey, request: ResolveRequest, resolvedBy: string | null,
): Promise<{ reapplied: number; dismissed: number; reverted: number }> {
  const ws = [key.landscapeId, key.versionId]
  if ('revert' in request) {
    const { rowCount } = await tx.query(
      `UPDATE read_model_model_epoch_overrides
          SET state = 'pending', batch_id = NULL, resolved_at = NULL, resolved_by = NULL
        WHERE landscape_id = $1 AND version_id = $2 AND batch_id = $3 AND state IN ('reapplied', 'dismissed')
          AND resolved_by IS NOT DISTINCT FROM $4`,
      [...ws, request.revert, resolvedBy])
    if (rowCount) await owePassToParkedClearEdits(tx, key)
    return { reapplied: 0, dismissed: 0, reverted: rowCount ?? 0 }
  }
  const reapplied = request.reapplied.length === 0 ? 0 : (await tx.query(
    `UPDATE read_model_model_epoch_overrides
        SET state = 'reapplied', batch_id = $4, resolved_at = now(), resolved_by = $5
      WHERE landscape_id = $1 AND version_id = $2 AND id = ANY($3::text[]) AND state = 'pending'`,
    [...ws, request.reapplied, request.batchId, resolvedBy])).rowCount ?? 0
  const dismissed = request.dismissed.length === 0 ? 0 : (await tx.query(
    `UPDATE read_model_model_epoch_overrides
        SET state = 'dismissed', batch_id = $4, resolved_at = now(), resolved_by = $5
      WHERE landscape_id = $1 AND version_id = $2 AND id = ANY($3::text[]) AND state = 'pending'`,
    [...ws, request.dismissed, request.batchId, resolvedBy])).rowCount ?? 0
  if (reapplied || dismissed) await owePassToParkedClearEdits(tx, key)
  return { reapplied, dismissed, reverted: 0 }
}

/**
 * on a STATIC workspace, owe one static pass to every
 * overlay segment whose clear-repair scan row holds a parked edit
 * (`late_seen` non-empty: the repair waited for her dismissal decision,
 * `staticClearRepair.ts`). The static plane has no periodic tick: without
 * this, a decision taken after the parking is read only at the segment's
 * next change, which may never come, and the fields of her edit no override
 * covers are never written. On `tx`, so it commits with the decision or not
 * at all. A pass that finds nothing owed saves the row with `late_seen`
 * emptied, which also ends the reaper's `clear-repair-held` keep. The queue
 * row is moved PAST what it projected, as `enrolForwardingHeads` does. An
 * ordinary workspace is left alone: its daily pass rescans every row.
 */
export async function owePassToParkedClearEdits(tx: Queryable, key: WorkspaceKey): Promise<number> {
  const { rowCount } = await tx.query(
    `INSERT INTO read_model_static_document_queue (
       landscape_id, version_id, document_id, revision, projected_revision, enqueued_at
     )
     SELECT DISTINCT scan.landscape_id, scan.version_id, scan.document_id, 1, 0, now()
       FROM read_model_overlay_clear_scans scan
       -- Only a segment the static plane lists: a queue row for any other is
       -- never consumed and wedges \`awaitStaticProjection\` (correctness
       -- lens, extended fix, B1). The listing implies a static workspace.
       JOIN read_model_static_documents document
         ON document.landscape_id = scan.landscape_id
        AND document.version_id = scan.version_id
        AND document.document_id = scan.document_id
        AND document.kind IN ('object-overlay', 'connection-overlay')
      WHERE scan.landscape_id = $1 AND scan.version_id = $2 AND scan.late_seen <> '{}'::jsonb
        AND EXISTS (SELECT 1 FROM read_model_static_workspaces static
                     WHERE static.landscape_id = $1 AND static.version_id = $2)
     ON CONFLICT (landscape_id, version_id, document_id) DO UPDATE SET
       revision = GREATEST(read_model_static_document_queue.revision,
                           read_model_static_document_queue.projected_revision) + 1,
       enqueued_at = now()`,
    [key.landscapeId, key.versionId],
  )
  return rowCount ?? 0
}

/** Retirement prunes the rows of a retired source (the end of the window).
 * A `dismissed` row is MOVED to `read_model_model_epoch_dismissals` by the
 * SAME statement: no instant where her dismissal is
 * in neither table. A row with no entity (none of the clear repair's) is
 * only pruned. A value kept from a duplicate stays while it waits:
 * nothing else holds it, and nobody may have been offered it yet. */
export async function pruneOverridesOfRetiredSources(tx: Queryable, key: WorkspaceKey): Promise<number> {
  const { rows } = await tx.query<{ pruned: string }>(
    `WITH gone AS (
       DELETE FROM read_model_model_epoch_overrides o
        WHERE o.landscape_id = $1 AND o.version_id = $2
          AND EXISTS (SELECT 1 FROM read_model_model_epoch_docs d WHERE d.document_id = o.source_doc AND d.state = 'retired')
          AND NOT (o.state = 'pending' AND starts_with(o.journal_id, $3))
       RETURNING o.*
     ), dismissed AS (
       SELECT gone.*, md5(COALESCE(gone.late_value::text, 'null')) AS value_key,
              jsonb_build_array(gone.entity_kind, gone.entity_id, gone.path, md5(COALESCE(gone.late_value::text, 'null'))) AS key_of
         FROM gone
        WHERE gone.state = 'dismissed' AND gone.entity_id IS NOT NULL AND NOT starts_with(gone.journal_id, $3)
     ), kept AS (
       INSERT INTO read_model_model_epoch_dismissals (
         landscape_id, version_id, entity_kind, entity_id, path, late_value, value_key,
         override_id, source_doc, resolved_at, late_actors
       )
       SELECT k.landscape_id, k.version_id, k.entity_kind, k.entity_id, k.path, k.late_value, k.value_key,
              k.id, k.source_doc, k.resolved_at,
              -- Every dismissed row of this key gives its actors; one with
              -- none makes the record value-only ('{}').
              CASE WHEN EXISTS (SELECT 1 FROM dismissed d WHERE d.key_of = k.key_of AND cardinality(d.late_actors) = 0)
                   THEN '{}'::text[]
                   ELSE ARRAY(SELECT DISTINCT a FROM dismissed d CROSS JOIN LATERAL unnest(d.late_actors) AS a
                               WHERE d.key_of = k.key_of ORDER BY a) END
         FROM (SELECT DISTINCT ON (key_of) * FROM dismissed) k
       ON CONFLICT (landscape_id, version_id, entity_kind, entity_id, path, value_key) DO UPDATE
         SET late_actors = CASE
           WHEN cardinality(COALESCE(read_model_model_epoch_dismissals.late_actors, '{}')) = 0
             OR cardinality(EXCLUDED.late_actors) = 0 THEN '{}'::text[]
           ELSE ARRAY(SELECT DISTINCT a FROM unnest(read_model_model_epoch_dismissals.late_actors || EXCLUDED.late_actors) AS a ORDER BY a) END
     )
     SELECT count(*)::text AS pruned FROM gone`,
    [key.landscapeId, key.versionId, DUPLICATE_JOURNAL])
  const rowCount = Number(rows[0]?.pruned ?? '0')
  // A pending row pruned is a decision that will never come: the edit it
  // held is owed its pass now.
  if (rowCount) await owePassToParkedClearEdits(tx, key)
  return rowCount
}
