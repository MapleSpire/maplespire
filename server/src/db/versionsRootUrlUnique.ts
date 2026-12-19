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
import type { SharedRootFinding } from '../maintenance/workspaceFsck.js'

/**
 * `versions.root_url` becomes UNIQUE, so two workspaces can
 * never again share one root document ("twins"). Twins force the two
 * workspaces into one database for ever (first-owner-wins admission is per
 * document), and the losing twin's cold boots hang
 * (`docs/lessons/fsck.md`, `shared-root`). No product path in this tree
 * creates one; this makes the
 * database refuse the next one.
 *
 * Runs as a REPEATABLE transactional migration (`0010` in
 * `schemaMigrations.ts`): every boot, until the constraint exists, then a
 * catalogue lookup. Inside the runner's transaction:
 *   1. a valid, non-partial UNIQUE index on `root_url` alone already there
 *      (this constraint's, or one made by hand under another name) → nothing
 *      to do, and no second index;
 *   2. `SET LOCAL lock_timeout` to `VERSIONS_ROOT_URL_LOCK_TIMEOUT_MS`, then a
 *      SAVEPOINT;
 *   3. `LOCK TABLE versions IN ACCESS EXCLUSIVE MODE` — the mode the ALTER
 *      takes anyway, taken FIRST: no write of `versions` can commit between
 *      the check and the constraint, and there is no lock upgrade for a
 *      read-then-write transaction to deadlock against (a SHARE ROW EXCLUSIVE
 *      lock upgraded by the ALTER did deadlock one, QA lens of 2026-12-14);
 *   4. the `shared-root` park check of fsck (`fsckSharedRoots`), the same
 *      function `npm run fsck` runs;
 *   5. on ANY finding: throw `SharedRootUrlError`, which names every twin.
 *      Nothing is deleted, merged or renamed. The transaction rolls back and the
 *      server does not start (`migrateWithRetry` in index.ts does not retry this
 *      error) until an operator removes the losing twin
 *      (`server/scripts/remove-workspace-alias.ts`);
 *   6. otherwise `ALTER TABLE versions ADD CONSTRAINT … UNIQUE (root_url)`.
 *      PostgreSQL validates every row while building the index, so the check
 *      is for the message and the constraint is the guard.
 *
 * A lock wait that hits the bound (SQLSTATE 55P03, at step 3) rolls back to the savepoint and DEFERS to the next boot,
 * logged — never a failed boot on ordinary contention, and never an unbounded
 * wait under the migration key that every other booting cell waits behind
 * (the shape migrations 0006/0008 were reviewed into). Until the constraint
 * exists, the ledger row of this repeatable entry says "ran", not "added": the
 * unique index itself, read in step 1, is the only proof.
 *
 * Cost when it does run: ACCESS EXCLUSIVE on `versions` (readers too) while
 * fsck reads it and a unique index is built over one row per workspace. Not
 * measured at fleet scale.
 */
export const VERSIONS_ROOT_URL_UNIQUE = 'versions_root_url_key'
export const VERSIONS_ROOT_URL_LOCK_TIMEOUT_MS = 500

export class SharedRootUrlError extends Error {
  readonly findings: SharedRootFinding[]

  constructor(findings: SharedRootFinding[]) {
    const lines = findings.map((finding) => `  ${finding.rootUrl}: ${finding.workspaces
      .map((w) => `${w.landscapeId}/${w.versionId}`).join(', ')}`)
    super(
      `versions.root_url cannot be made UNIQUE: fsck shared-root found ${findings.length} root(s) shared by `
      + `several workspaces. Nothing was changed or deleted; remove the losing twin `
      + `(server/scripts/remove-workspace-alias.ts) and restart.\n${lines.join('\n')}`,
    )
    this.name = 'SharedRootUrlError'
    this.findings = findings
  }
}

/** True when `error`, or the cause the migration runner wraps it in, is a
 * refusal on twins — an operator decision, not a database that is not ready. */
export function isSharedRootUrlRefusal(error: unknown): boolean {
  return error instanceof SharedRootUrlError
    || (error instanceof Error && error.cause instanceof SharedRootUrlError)
}

export type VersionsRootUrlUniqueOutcome = 'present' | 'added' | 'deferred'

/** Must run inside a transaction (the runner's): it uses SET LOCAL, a
 * SAVEPOINT and LOCK TABLE, each of which needs one. */
export async function addVersionsRootUrlUnique(
  client: Queryable,
  log: (message: string) => void = (message) => console.warn(message),
): Promise<VersionsRootUrlUniqueOutcome> {
  const { rows } = await client.query<{ present: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM pg_index i
         JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = i.indkey[0]
        WHERE i.indrelid = 'versions'::regclass AND i.indisunique AND i.indisvalid
          AND i.indnkeyatts = 1 AND i.indpred IS NULL AND i.indexprs IS NULL
          AND a.attname = 'root_url'
     ) AS present`,
  )
  if (rows[0]?.present === true) return 'present'
  // Loaded here, not at module scope: workspaceFsck pulls in the Automerge and
  // read-model graph, which the migration list (imported by every boot and by
  // the vitest global setup) has no reason to evaluate before it is needed.
  // And before the LOCK, so no writer of `versions` waits on module loading.
  const { fsckSharedRoots } = await import('../maintenance/workspaceFsck.js')
  await client.query(`SET LOCAL lock_timeout = '${VERSIONS_ROOT_URL_LOCK_TIMEOUT_MS}ms'`)
  await client.query('SAVEPOINT versions_root_url_unique')
  try {
    await client.query('LOCK TABLE versions IN ACCESS EXCLUSIVE MODE')
    const findings = await fsckSharedRoots(client)
    if (findings.length > 0) throw new SharedRootUrlError(findings)
    await client.query(`ALTER TABLE versions ADD CONSTRAINT ${VERSIONS_ROOT_URL_UNIQUE} UNIQUE (root_url)`)
  } catch (error) {
    if ((error as { code?: unknown })?.code !== '55P03') throw error
    await client.query('ROLLBACK TO SAVEPOINT versions_root_url_unique')
    log(`[migrations] versions.root_url UNIQUE deferred to the next boot: a lock wait hit ${VERSIONS_ROOT_URL_LOCK_TIMEOUT_MS}ms`)
    return 'deferred'
  }
  return 'added'
}
