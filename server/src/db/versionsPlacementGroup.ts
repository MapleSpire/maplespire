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

import type { Queryable } from '../readModel/types.js'

/**
 * The PLACEMENT GROUP of a draft, the version whose partition
 * slot the draft shares (`syncCells/placementGroup.ts` applies it).
 *
 * `versions.placement_group_version_id` is NULL except on a draft, where it is
 * the group of its parent when the parent is itself a draft, else the parent.
 * A draft whose parent row is missing, or in another landscape, or that sits on
 * a parent cycle, is its own group; the fill logs those.
 *
 * Written once, at birth, and never updated: deriving it from
 * `parent_version_id` at each read would move every draft of a chain when one
 * link is deleted (`deleteVersion` does not look for drafts). Nothing in the
 * database forbids an UPDATE; no statement here makes one. Deleting the GROUP
 * itself deletes its `workspace_placement` row too: in `placed` mode its drafts
 * then go together to the slot of its hash.
 *
 * A BEFORE INSERT trigger writes it rather than the statements that create a
 * draft (`createDraft`, `versionCopyRequest.ts`): a binary that predates this
 * column creates drafts too, during an update or after a rollback. It is not
 * SECURITY DEFINER, and it names the table's own schema because a writer's
 * search_path may not hold it. A value already given is kept (a restore).
 *
 * Migration `0011`, REPEATABLE and transactional: a catalogue read plus a look
 * for a draft without a group, and nothing else once both are settled.
 * Otherwise ACCESS EXCLUSIVE on `versions`, then column, trigger and fill in
 * the same transaction, so no draft can commit between them without a group.
 * The wait for that lock is bounded. When it expires, one slot never reads the
 * column, so the work is DEFERRED to the next boot; above one slot a cell
 * cannot place a draft without it, so the boot is refused by name
 * (`migrateWithRetry` in index.ts retries it first).
 */
export const PLACEMENT_GROUP_LOCK_TIMEOUT_MS = 500

export class PlacementGroupMigrationBlockedError extends Error {
  constructor() {
    super('versions.placement_group_version_id could not be added: the lock on `versions` was not granted within '
      + `${PLACEMENT_GROUP_LOCK_TIMEOUT_MS}ms. With more than one partition a draft cannot be placed without it.`)
    this.name = 'PlacementGroupMigrationBlockedError'
  }
}

export type VersionsPlacementGroupOutcome = 'present' | 'added' | 'deferred'

const FILL_SQL = `
  WITH RECURSIVE walk AS (
    SELECT id AS draft_id, id AS at_id, ARRAY[id] AS path, NULL::text AS found, NULL::text AS problem
      FROM versions
     WHERE kind = 'draft' AND placement_group_version_id IS NULL
    UNION ALL
    SELECT walk.draft_id, parent.id, walk.path || parent.id,
           CASE WHEN parent.id IS NULL THEN here.id
                WHEN parent.kind <> 'draft' THEN parent.id
                WHEN parent.placement_group_version_id IS NOT NULL THEN parent.placement_group_version_id
                WHEN parent.id = ANY(walk.path) THEN walk.draft_id END,
           CASE WHEN parent.id IS NULL THEN 'parent missing'
                WHEN parent.kind = 'draft' AND parent.placement_group_version_id IS NULL
                  AND parent.id = ANY(walk.path) THEN 'parent cycle' END
      FROM walk
      JOIN versions here ON here.id = walk.at_id
      LEFT JOIN versions parent ON parent.id = here.parent_version_id AND parent.landscape_id = here.landscape_id
     WHERE walk.found IS NULL
  ), filled AS (
    UPDATE versions SET placement_group_version_id = walk.found
      FROM walk
     WHERE walk.draft_id = versions.id AND walk.found IS NOT NULL
    RETURNING versions.landscape_id, versions.id, walk.problem
  )
  SELECT landscape_id, id, problem FROM filled WHERE problem IS NOT NULL ORDER BY landscape_id, id`

/** Must run inside a transaction (the runner's): SET LOCAL, SAVEPOINT, LOCK. */
export async function addVersionsPlacementGroup(
  client: Queryable,
  options: { partitionCount: number; log?: (message: string) => void },
): Promise<VersionsPlacementGroupOutcome> {
  const log = options.log ?? ((message: string) => console.warn(message))
  const { rows } = await client.query<{ present: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'versions'::regclass
                       AND attname = 'placement_group_version_id' AND NOT attisdropped)
        AND EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'versions'::regclass
                       AND tgname = 'trg_versions_placement_group' AND tgenabled <> 'D') AS present`,
  )
  if (rows[0]?.present === true) {
    const missing = await client.query(
      "SELECT 1 FROM versions WHERE kind = 'draft' AND placement_group_version_id IS NULL LIMIT 1")
    if (missing.rows.length === 0) return 'present'
  }
  await client.query(`SET LOCAL lock_timeout = '${PLACEMENT_GROUP_LOCK_TIMEOUT_MS}ms'`)
  await client.query('SAVEPOINT versions_placement_group')
  try {
    await client.query('LOCK TABLE versions IN ACCESS EXCLUSIVE MODE')
  } catch (error) {
    if ((error as { code?: unknown })?.code !== '55P03') throw error
    await client.query('ROLLBACK TO SAVEPOINT versions_placement_group')
    if (options.partitionCount > 1) throw new PlacementGroupMigrationBlockedError()
    log('[migrations] versions.placement_group_version_id deferred to the next boot: '
      + `the lock on versions was not granted within ${PLACEMENT_GROUP_LOCK_TIMEOUT_MS}ms`)
    return 'deferred'
  }
  await client.query('ALTER TABLE versions ADD COLUMN IF NOT EXISTS placement_group_version_id TEXT')
  await client.query(`
    CREATE OR REPLACE FUNCTION set_versions_placement_group() RETURNS trigger AS $$
    BEGIN
      IF NEW.kind <> 'draft' THEN
        NEW.placement_group_version_id := NULL;
      ELSIF NEW.placement_group_version_id IS NULL THEN
        EXECUTE format(
          'SELECT CASE WHEN kind = ''draft'' THEN placement_group_version_id ELSE id END
             FROM %I.versions WHERE id = $1 AND landscape_id = $2', TG_TABLE_SCHEMA)
          INTO NEW.placement_group_version_id
          USING NEW.parent_version_id, NEW.landscape_id;
        NEW.placement_group_version_id := COALESCE(NEW.placement_group_version_id, NEW.id);
      END IF;
      RETURN NEW;
    END;
    $$ LANGUAGE plpgsql
  `)
  await client.query('DROP TRIGGER IF EXISTS trg_versions_placement_group ON versions')
  await client.query(`
    CREATE TRIGGER trg_versions_placement_group
    BEFORE INSERT ON versions
    FOR EACH ROW EXECUTE FUNCTION set_versions_placement_group()
  `)
  const alone = await client.query<{ landscape_id: string; id: string; problem: string }>(FILL_SQL)
  if (alone.rows.length > 0) {
    log(`[migrations] ${alone.rows.length} draft(s) placed on their own, their parent cannot be followed: `
      + alone.rows.slice(0, 20).map((row) => `${row.landscape_id}/${row.id} (${row.problem})`).join(', ')
      + (alone.rows.length > 20 ? ', …' : ''))
  }
  return 'added'
}
