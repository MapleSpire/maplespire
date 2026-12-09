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
 * the summary version copy — the tables of the asynchronous copy of a summary workspace
 * (`versionCopy.ts` for the mechanism). Four tables and one trigger:
 *
 *  - `read_model_version_copies`: one row per copy — its source, its state
 *    (`preparing` → `published`, or `failed`), its fencing `attempt`, what the
 *    source's read model said at the instant of the request.
 *  - `read_model_version_copy_documents`: the source's documents AT THE
 *    REQUEST (its allow-list and its claims, read in the request's
 *    transaction) and the id each one gets in the copy, minted once and kept
 *    across attempts.
 *  - `read_model_version_copy_pins`: the storage chunk KEYS of those
 *    documents, read in the same transaction — the request instant. A
 *    document's durable state at that instant IS the set of its chunks at that
 *    instant (Automerge chunks are content-addressed and immutable; a later
 *    save adds a chunk, a compaction replaces several with one), so pinning the
 *    keys pins the heads without reading a byte.
 *  - `read_model_version_copy_chunks`: the bytes of a pinned chunk that was
 *    DELETED from `automerge_storage` after the request (a compaction, a GC of
 *    the source, the source deleted). Written by the trigger below and nothing
 *    else — copy-on-delete, so a copy never depends on what its source does
 *    next.
 *
 * Every table carries `landscape_id`/`version_id` of the COPY and the
 * `read_model_` prefix, so the backup's static-plane fingerprint
 * (`backup/backupRestore.ts`, `collectStaticPlaneFingerprint`) hashes them per
 * workspace without a list to maintain. The documents and pins cascade from
 * the copy row; the copy row and its kept chunks are deleted with its version
 * (`landscapes.ts`, `deleteVersion`) and swept when the version is gone
 * another way (a landscape deleted: `versionCopyQueue.ts`).
 *
 * THE TRIGGER is a per-row BEFORE DELETE on `automerge_storage`: when the row
 * being deleted is pinned by any copy, its bytes are kept for that copy, in
 * the deleting transaction. One index probe on `read_model_version_copy_pins
 * (key)` per deleted row, an empty probe when no copy is in flight. It covers
 * every delete path at once — the adapter's `remove`/`removeRange`, the
 * snapshot compaction, the GC sweep, the minted-orphan reaper — which is why
 * it is a trigger and not a call in each of them.
 */

import type { Queryable } from './types.js'

export async function ensureVersionCopySchema(db: Queryable): Promise<void> {
  await db.query(`
    CREATE TABLE IF NOT EXISTS read_model_version_copies (
      landscape_id       TEXT NOT NULL,
      version_id         TEXT NOT NULL,
      source_version_id  TEXT NOT NULL,
      mode               TEXT NOT NULL CHECK (mode IN ('version', 'draft')),
      state              TEXT NOT NULL DEFAULT 'preparing'
                           CHECK (state IN ('preparing', 'published', 'failed')),
      phase              TEXT NOT NULL DEFAULT 'requested',
      attempt            BIGINT NOT NULL DEFAULT 0 CHECK (attempt >= 0),
      root_document_id   TEXT NOT NULL,
      org_id             TEXT,
      source_generation  BIGINT,
      source_owed        BIGINT,
      source_digest      JSONB,
      pinned_documents   INTEGER NOT NULL DEFAULT 0,
      pinned_chunks      INTEGER NOT NULL DEFAULT 0,
      requested_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
      published_at       TIMESTAMPTZ,
      last_error         TEXT,
      report             JSONB,
      PRIMARY KEY (landscape_id, version_id)
    )
  `)
  await db.query(`CREATE INDEX IF NOT EXISTS idx_read_model_version_copies_preparing
    ON read_model_version_copies (landscape_id, version_id) WHERE state = 'preparing'`)
  await db.query(`
    CREATE TABLE IF NOT EXISTS read_model_version_copy_documents (
      landscape_id        TEXT NOT NULL,
      version_id          TEXT NOT NULL,
      source_document_id  TEXT NOT NULL,
      kind                TEXT NOT NULL,
      entity_id           TEXT,
      copy_document_id    TEXT,
      state               TEXT NOT NULL DEFAULT 'pending'
                            CHECK (state IN ('pending', 'written', 'lazy', 'materialized', 'skipped')),
      PRIMARY KEY (landscape_id, version_id, source_document_id),
      CONSTRAINT read_model_version_copy_documents_copy_fk
        FOREIGN KEY (landscape_id, version_id)
        REFERENCES read_model_version_copies (landscape_id, version_id) ON DELETE CASCADE
    )
  `)
  await db.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_read_model_version_copy_documents_copy_id
    ON read_model_version_copy_documents (copy_document_id) WHERE copy_document_id IS NOT NULL`)
  await db.query(`
    CREATE TABLE IF NOT EXISTS read_model_version_copy_pins (
      landscape_id        TEXT NOT NULL,
      version_id          TEXT NOT NULL,
      source_document_id  TEXT NOT NULL,
      key                 TEXT NOT NULL,
      PRIMARY KEY (landscape_id, version_id, key),
      CONSTRAINT read_model_version_copy_pins_copy_fk
        FOREIGN KEY (landscape_id, version_id)
        REFERENCES read_model_version_copies (landscape_id, version_id) ON DELETE CASCADE
    )
  `)
  await db.query(`CREATE INDEX IF NOT EXISTS idx_read_model_version_copy_pins_key
    ON read_model_version_copy_pins (key)`)
  await db.query(`CREATE INDEX IF NOT EXISTS idx_read_model_version_copy_pins_document
    ON read_model_version_copy_pins (landscape_id, version_id, source_document_id)`)
  await db.query(`
    CREATE TABLE IF NOT EXISTS read_model_version_copy_chunks (
      landscape_id  TEXT NOT NULL,
      version_id    TEXT NOT NULL,
      key           TEXT NOT NULL,
      data          BYTEA NOT NULL,
      PRIMARY KEY (landscape_id, version_id, key)
    )
  `)
  // NO foreign key on the kept chunks, deliberately: the trigger inserts here
  // from inside the SOURCE's deletes, and a foreign key would make those
  // deletes wait on — and then FAIL with 23503 after — a concurrent delete of
  // the copy (review, locks lens I4): a compaction on the sync path, or a
  // whole GC sweep, failing for an unrelated workspace. Kept chunks are
  // deleted with their copy explicitly (`landscapes.ts`, `deleteVersion`) and
  // swept when their copy is gone (`versionCopyQueue.ts`).
  await ensureVersionCopyStorageTrigger(db)
}

/**
 * The copy-on-delete trigger (see the module header). Created only once
 * `automerge_storage` exists: the boot's baseline creates it before the read
 * model schema (`db/schemaMigrations.ts`), a test schema may create it after
 * — and then calls this again. `SET search_path FROM CURRENT` pins the
 * schema the function resolves its tables in to the one it was created in,
 * whatever the deleting session's path is.
 */
export async function ensureVersionCopyStorageTrigger(db: Queryable): Promise<boolean> {
  const { rows } = await db.query<{ present: boolean }>(
    `SELECT to_regclass('automerge_storage') IS NOT NULL
            AND to_regclass('read_model_version_copy_pins') IS NOT NULL AS present`,
  )
  if (!rows[0]?.present) return false
  await db.query(`
    CREATE OR REPLACE FUNCTION read_model_version_copy_keep_pinned_chunk() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path FROM CURRENT
    AS $$
    BEGIN
      INSERT INTO read_model_version_copy_chunks (landscape_id, version_id, key, data)
      SELECT pin.landscape_id, pin.version_id, OLD.key, OLD.data
        FROM read_model_version_copy_pins pin
       WHERE pin.key = OLD.key
      ON CONFLICT (landscape_id, version_id, key) DO NOTHING;
      RETURN OLD;
    END
    $$
  `)
  await db.query(`
    CREATE OR REPLACE TRIGGER trg_read_model_version_copy_keep_pinned_chunk
      BEFORE DELETE ON automerge_storage
      FOR EACH ROW EXECUTE FUNCTION read_model_version_copy_keep_pinned_chunk()
  `)
  return true
}
