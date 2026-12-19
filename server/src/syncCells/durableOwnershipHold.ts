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

import type { PoolClient } from 'pg'
import type { WorkspaceKey } from '../rbac/docScope.js'
import { WriteAuthorityUnavailableError } from './writeAuthority.js'

/**
 * KEEP A WORKSPACE FROM CHANGING CELL WHILE SOMETHING ELSE IS WRITTEN.
 *
 * A shared lock on the workspace's ownership row, at the token this cell holds:
 * what every fenced document write takes (`automergeStorage.ts`). A successor
 * must update that row before it serves the workspace (`persistLease`), so it
 * waits until `release()`.
 *
 * Its own connection and its own transaction, because what it protects is in
 * the GLOBAL database while the ownership row belongs to the CELL's.
 *
 * The lease itself is renewed in Redis, without this lock. What waits for it is
 * every WRITE of the row: the refresh of its observed expiry, its release, and a
 * new acquisition, this cell's own recovery included. Each waits under its own
 * pool's `lock_timeout`.
 *
 * It protects nothing once its connection is gone: the holder reads `lost` just
 * before committing, and `release()` says whether the lock lasted until the end.
 */
export interface DurableOwnershipHold {
  /** The connection died: PostgreSQL has released the lock. */
  readonly lost: boolean
  /** Give the lock and the connection back. Never throws. Returns whether the
   *  lock was held until now. */
  release(): Promise<boolean>
}

/** The connection died while the row was being locked: nothing is held. */
export class DurableHoldConnectionError extends Error {
  constructor(options: ErrorOptions) {
    super('the connection holding the ownership row was lost', options)
    this.name = 'DurableHoldConnectionError'
  }
}

const LOCK_TIMEOUT_MS = 2_000
const STATEMENT_TIMEOUT_MS = 2_500
/** PostgreSQL ends the hold itself if this process stalls. Longer than the
 *  statements it has to outlive (`defaultVersionWrite.ts`). */
export const DURABLE_HOLD_IDLE_TIMEOUT_MS = 10_000

/** Takes over the client, whatever happens. Throws `WriteAuthorityUnavailableError`
 *  when the row is not at this cell's token. */
export async function holdDurableOwnership(
  client: PoolClient, workspace: WorkspaceKey, fencingToken: string,
): Promise<DurableOwnershipHold> {
  let failure: Error | undefined
  // A checked-out client has no listener of the pool's: without this one, a
  // lost connection would be an uncaught exception.
  const onError = (error: Error): void => { failure ??= error }
  client.on('error', onError)
  const release = async (): Promise<boolean> => {
    // A failed ROLLBACK leaves the session in an unknown state: the client is
    // destroyed instead of returned, which releases the lock as well.
    await client.query('ROLLBACK').catch((error: Error) => { failure ??= error })
    client.off('error', onError)
    client.release(failure)
    return failure === undefined
  }
  try {
    await client.query('BEGIN')
    await client.query(
      `SELECT set_config('lock_timeout', $1, true), set_config('statement_timeout', $2, true),
              set_config('idle_in_transaction_session_timeout', $3, true)`,
      [LOCK_TIMEOUT_MS, STATEMENT_TIMEOUT_MS, DURABLE_HOLD_IDLE_TIMEOUT_MS].map(String),
    )
    const { rows } = await client.query<{ fencing_token: string; released_at: Date | null }>(
      `SELECT fencing_token::text AS fencing_token, released_at FROM sync_workspace_ownership
       WHERE landscape_id = $1 AND version_id = $2 FOR SHARE`,
      [workspace.landscapeId, workspace.versionId],
    )
    const owner = rows[0]
    if (!owner || owner.released_at || owner.fencing_token !== fencingToken) {
      throw new WriteAuthorityUnavailableError('not-owner', workspace)
    }
  } catch (error) {
    if (!(await release())) throw new DurableHoldConnectionError({ cause: error })
    throw error
  }
  return { get lost() { return failure !== undefined }, release }
}
