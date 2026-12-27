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

import type { Pool, PoolClient } from 'pg'
import type { WorkspaceKey } from '../rbac/docScope.js'
import { DurableHoldConnectionError, holdDurableOwnership, type DurableOwnershipHold } from './durableOwnershipHold.js'
import { WriteAuthorityUnavailableError, type WriteAuthority } from './writeAuthority.js'

/**
 * MOVING `landscapes.default_version_id` WHILE HOLDING THE VERSION BEING LEFT.
 *
 * The request was placed on the cell that owns that version, because only its
 * sockets need draining (`defaultVersionRepoint.ts`). Placement is a reading of
 * a moment; this is what ties it to the write:
 *
 *  1. Lock the LANDSCAPE row, then read its default. A concurrent change waits
 *     here and then sees the other's result, so the version reported as left is
 *     the one really left.
 *  2. Lock the version ARRIVED AT, if it can be a default, and register its
 *     access (`registerAccess`). Once it is the default, the next change is
 *     placed on it and asks for that access: without it, an organisation
 *     administrator could not leave it any more. Same transaction as the write,
 *     so a change refused later leaves no trace of it.
 *  3. Hold the OWNERSHIP row of the version being left, on the cell's side
 *     (`durableOwnershipHold.ts`). No other cell can start serving that version
 *     until it is let go, so a tab that reconnects elsewhere finds the new
 *     default.
 *  4. Write, commit, and only then let go.
 *
 * Two transactions, not one: the catalogue is GLOBAL and the ownership row is
 * the CELL's, two databases in the target.
 *
 * THE ORDER IS LANDSCAPE, VERSION ARRIVED AT, ITS RIGHTS, THEN OWNERSHIP OF THE
 * VERSION LEFT. Deleting a landscape takes landscape then ownership, through its
 * cascade; the reverse here would deadlock with it. It
 * also means no lock is waited for while the ownership row is held.
 */

/** Ceilings of the catalogue transaction, in ms: a lock wait, a statement, and
 *  the silence between two statements if this process stalls. */
export const DEFAULT_VERSION_LOCK_TIMEOUT_MS = 2_000
export const DEFAULT_VERSION_STATEMENT_TIMEOUT_MS = 2_500
/** Longer than the hold's own lock wait. Shorter than a pool's checkout wait
 *  (`connectionTimeoutMillis`): if the cell's pool is full, PostgreSQL gives the
 *  landscape back first and the change is refused. */
export const DEFAULT_VERSION_IDLE_TIMEOUT_MS = 4_000

/** What `landscapes.default_version_id` may name, over `versions`. */
// a copy being prepared, or failed, has no root to boot: never the default.
// nor a draft, by any entry. A landscape whose default is already a draft
// is left as it is, and can still move to a real version: only the version
// ARRIVED AT is asked this.
const CAN_BE_DEFAULT_SQL = `id = $2 AND landscape_id = $1 AND kind <> 'draft' AND status NOT IN ('preparing', 'copy-failed')`

/** the version named is a draft of this landscape. Nothing was written. */
export class DraftCannotBeDefaultError extends Error {
  readonly code = 'draft-not-default'
  readonly status = 409
  constructor(readonly versionId: string) {
    super(`"${versionId}" is a draft, and a draft cannot become the default version: merge it into a version first, then make that version the default`)
    this.name = 'DraftCannotBeDefaultError'
  }
}

/** The ceilings, and a deadlock: `scripts/remove-workspace-alias.ts` deletes a
 *  version, then its landscape. */
const TRY_AGAIN_CODES: ReadonlySet<unknown> = new Set(['55P03', '57014', '25P03', '40P01'])

/** A ceiling, a deadlock, a full pool, a lost connection or rights that could
 *  not be registered stopped the change BEFORE its commit: nothing was written. */
export class DefaultVersionBusyError extends Error {
  readonly code = 'default-version-busy'
  constructor(options?: ErrorOptions) {
    super('the default version could not be changed right now: nothing was written, try again', options)
    this.name = 'DefaultVersionBusyError'
  }
}

/** The commit was sent and its answer was lost. Asking again is harmless. */
export class DefaultVersionUnconfirmedError extends Error {
  readonly code = 'default-version-unconfirmed'
  constructor(options?: ErrorOptions) {
    super('the change of default version may or may not have been applied: check it, then try again', options)
    this.name = 'DefaultVersionUnconfirmedError'
  }
}

/** No connection to be had: nothing was written. */
async function checkout(db: Pick<Pool, 'connect'>): Promise<PoolClient> {
  return db.connect().catch((cause: Error) => { throw new DefaultVersionBusyError({ cause }) })
}

export interface DefaultVersionWrite {
  /** The catalogue's pool. */
  db: Pick<Pool, 'connect'>
  /** The pool of the cell's ownership rows, asked only when there is a lease. */
  cellDb: () => Pick<Pool, 'connect'>
  landscapeId: string
  versionId: string
  /**
   * Gives the version arrived at its row in the rights, inside the catalogue's
   * transaction. A failure, whatever it is, refuses the change as retryable.
   */
  registerAccess: (client: PoolClient) => Promise<unknown>
  /** This process's authority over a workspace; throws when it has none. */
  authorityOver: (workspace: WorkspaceKey) => WriteAuthority
  /**
   * Called with the version left, once the change is committed — OR once its
   * commit was sent and the answer was lost. In that case nobody can say
   * whether the default moved, and a retry cannot either: it would find the new
   * default in place and nothing left to announce. `confirmed` says which: true
   * only when the COMMIT answered. A drain for a change that did not happen
   * costs its tabs one reconnect to the same version; an announcement of
   * one would hold them detached for its whole window, so only a confirmed
   * change is announced on the open sockets (`defaultVersionRepoint.ts`).
   */
  onMoved: (previousVersionId: string | null, confirmed: boolean) => void
}

/** Returns false when the version cannot be a default of this landscape. */
export async function writeDefaultVersion(write: DefaultVersionWrite): Promise<boolean> {
  const { landscapeId, versionId } = write
  const client = await checkout(write.db)
  let connectionError: Error | undefined
  let releaseError: Error | undefined
  let hold: DurableOwnershipHold | null = null
  let committing: { previousVersionId: string | null } | null = null
  // BEFORE any connection is given back: that takes a round trip which can hang,
  // and the tabs would not be told of a change that is already in place.
  let announced = false
  const announce = (confirmed: boolean): void => {
    if (!committing || announced) return
    announced = true
    write.onMoved(committing.previousVersionId, confirmed)
  }
  // A checked-out client has no listener of the pool's: without this one, a
  // connection lost between two statements would be an uncaught exception.
  const onConnectionError = (error: Error): void => { connectionError ??= error }
  client.on('error', onConnectionError)
  try {
    await client.query('BEGIN')
    await client.query(
      `SELECT set_config('lock_timeout', $1, true), set_config('statement_timeout', $2, true),
              set_config('idle_in_transaction_session_timeout', $3, true)`,
      [DEFAULT_VERSION_LOCK_TIMEOUT_MS, DEFAULT_VERSION_STATEMENT_TIMEOUT_MS, DEFAULT_VERSION_IDLE_TIMEOUT_MS].map(String),
    )
    const { rows: landscapes } = await client.query<{ default_version_id: string | null }>(
      'SELECT default_version_id FROM landscapes WHERE id = $1 FOR NO KEY UPDATE',
      [landscapeId],
    )
    const previousVersionId = landscapes[0]?.default_version_id ?? null
    // KEY SHARE: a deletion of this version waits for the end of the change; one
    // already under way is waited for here, and the version is then gone.
    const { rowCount: eligible } = await client.query(
      `SELECT 1 FROM versions WHERE ${CAN_BE_DEFAULT_SQL} FOR KEY SHARE`,
      [landscapeId, versionId],
    )
    if (eligible === 0) {
      // Why not: a draft gets its own answer, everything else stays "not found".
      const { rowCount: draft } = await client.query(
        `SELECT 1 FROM versions WHERE id = $2 AND landscape_id = $1 AND kind = 'draft'`,
        [landscapeId, versionId],
      )
      // Rolled back by the catch, like any refusal before the commit.
      if (draft) throw new DraftCannotBeDefaultError(versionId)
      await client.query('ROLLBACK')
      return false
    }
    await write.registerAccess(client).catch((cause: unknown) => { throw new DefaultVersionBusyError({ cause }) })
    if (previousVersionId !== null && previousVersionId !== versionId) {
      // A separate statement on purpose: joined to the locking read above, the
      // version row could be the one of the default as it was before the wait.
      const { rows: left } = await client.query<{ status: string }>(
        'SELECT status FROM versions WHERE id = $1 AND landscape_id = $2',
        [previousVersionId, landscapeId],
      )
      // Only an active version can be owned (`OWNABLE_WORKSPACES_SQL`).
      if (left[0]?.status === 'active') {
        const workspace = { landscapeId, versionId: previousVersionId }
        const { fencingToken } = write.authorityOver(workspace)
        // Null: no ownership in this deployment, so nothing to hold.
        if (fencingToken !== null) hold = await holdDurableOwnership(await checkout(write.cellDb()), workspace, fencingToken)
      }
    }
    const { rowCount } = await client.query(
      `UPDATE landscapes SET default_version_id = $2
       WHERE id = $1 AND EXISTS (SELECT 1 FROM versions WHERE ${CAN_BE_DEFAULT_SQL})`,
      [landscapeId, versionId],
    )
    if (rowCount === 0) {
      await client.query('ROLLBACK')
      return false
    }
    if (hold?.lost) {
      throw new WriteAuthorityUnavailableError('not-owner', { landscapeId, versionId: previousVersionId! })
    }
    committing = { previousVersionId }
    await client.query('COMMIT')
    announce(true)
  } catch (error) {
    announce(false)
    // A failed ROLLBACK leaves the session in an unknown state: destroy the
    // client instead of returning it to the pool.
    await client.query('ROLLBACK').catch((failure: Error) => { releaseError = failure })
    if (committing) throw new DefaultVersionUnconfirmedError({ cause: error })
    // A refusal the database already answered stays a refusal, even if the
    // connection fails afterwards: "try again" would loop on a draft forever.
    if (error instanceof DraftCannotBeDefaultError) throw error
    if (connectionError || error instanceof DurableHoldConnectionError
      || TRY_AGAIN_CODES.has((error as { code?: unknown } | null)?.code)) {
      throw new DefaultVersionBusyError({ cause: error })
    }
    throw error
  } finally {
    client.off('error', onConnectionError)
    client.release(releaseError ?? connectionError)
    // LAST: after the commit, or after the rollback.
    const heldThroughout = hold === null || await hold.release()
    if (!heldThroughout && committing) {
      // The lock went around the commit. Another cell may have served the
      // old version meanwhile; the drain's `ownedAtDrain` says whether it does.
      console.warn(JSON.stringify({ event: 'sync.cell.default_version_hold_lost', landscapeId, versionId }))
    }
  }
  return true
}
