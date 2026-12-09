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
 * the born-summary promotion — the table of the born-summary promotions owed by a creation
 * (`summaryBirthQueue.ts` for the mechanism). Its own module, with no imports,
 * because `db.ts` creates it right after `versions`, which it references.
 *
 * One row per born-summary version (a version is born once), deleted with its
 * version. `generation` is bumped by every claim and fences every write of a
 * run; `claimed_until` is the claim lease (and, once handed back, the
 * not-before of the next claim).
 */

interface SchemaDb {
  query(text: string): Promise<unknown>
}

interface PendingDb {
  query(text: string, values: unknown[]): Promise<{ rows: unknown[] }>
}

/** Is this workspace's born-summary promotion still owed? Here (no imports)
 * because the sync upgrade path asks it too (`automergeServer.ts`). */
export async function summaryBirthPending(db: PendingDb, key: { landscapeId: string; versionId: string }): Promise<boolean> {
  const { rows } = await db.query(
    `SELECT 1 FROM summary_birth_requests WHERE version_id = $1 AND landscape_id = $2 AND state = 'pending'`,
    [key.versionId, key.landscapeId],
  )
  return rows.length > 0
}

export async function ensureSummaryBirthSchema(db: SchemaDb): Promise<void> {
  await db.query(`
    CREATE TABLE IF NOT EXISTS summary_birth_requests (
      version_id     TEXT PRIMARY KEY REFERENCES versions(id) ON DELETE CASCADE,
      landscape_id   TEXT NOT NULL,
      name           TEXT NOT NULL,
      org_id         TEXT,
      requested_by   TEXT NOT NULL,
      requested_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
      state          TEXT NOT NULL DEFAULT 'pending'
                       CHECK (state IN ('pending', 'applied', 'refused', 'failed')),
      claimed_by     TEXT,
      claimed_until  TIMESTAMPTZ,
      generation     BIGINT NOT NULL DEFAULT 0,
      runs           INTEGER NOT NULL DEFAULT 0,
      attempts       INTEGER NOT NULL DEFAULT 0,
      last_error     TEXT,
      outcome        JSONB,
      completed_at   TIMESTAMPTZ,
      completed_by   TEXT
    )
  `)
  // When a runner first took it: the give-up deadlines run from here, never
  // from the request (a queue that was off or a cell that was down must not
  // make a birth refused on its first try).
  await db.query('ALTER TABLE summary_birth_requests ADD COLUMN IF NOT EXISTS first_claimed_at TIMESTAMPTZ')
  await db.query(`CREATE INDEX IF NOT EXISTS idx_summary_birth_requests_pending
    ON summary_birth_requests (requested_at) WHERE state = 'pending'`)
}
