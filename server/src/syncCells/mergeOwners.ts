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

import type { WorkspaceKey } from '../rbac/docScope.js'
import {
  requireWriteAuthority,
  WriteAuthorityUnavailableError,
  type WriteAuthorityOwnership,
} from './writeAuthority.js'

/**
 * MAY THIS CELL MERGE THIS DRAFT? It writes the parent, and it READS the draft:
 * a cell that does not hold the draft reads the copy it cached before another
 * cell edited it, answers success, and the edits are in no live model
 * (`mergeTwoOwners.integration.test.ts`).
 *
 * The draft's own lease is taken only at the reconcile that follows
 * `create_draft`, so "slot held, lease not held" has two meanings, and
 * `sync_workspace_ownership` tells them apart (a row lives as long as its draft):
 *  - no row: no cell ever leased the draft, so none could edit it. Merge;
 *  - a row: this cell is taking the lease, for the first time or back from
 *    another cell, and evicts its old copies just before it holds it (all but
 *    the root document: a limit older than this check).
 *    Wait a little for that, then refuse with a retryable 503.
 */

export const MERGE_TWO_OWNERS_CODE = 'merge-two-owners'
export const MERGE_TWO_OWNERS_MESSAGE =
  'This draft and the live model are held by two different servers, so they cannot be merged for now. '
  + 'Nothing was changed and your draft is intact.'

/** No cell can run this merge while the slots stay as they are: not a 503. */
export class MergeTwoOwnersError extends Error {
  readonly code = MERGE_TWO_OWNERS_CODE

  constructor() {
    super(MERGE_TWO_OWNERS_MESSAGE)
    this.name = 'MergeTwoOwnersError'
  }
}

export interface MergeOwnersQuery {
  query(sql: string, values: unknown[]): Promise<{ rows: unknown[] }>
}

export interface MergeOwnersOptions {
  db: MergeOwnersQuery
  ownership: WriteAuthorityOwnership | null
  /** Is ownership required on this process? See `requireWriteAuthority`. */
  required?: boolean
  parent: WorkspaceKey
  draft: WorkspaceKey
  /** How long to wait for a lease being taken, and how often to look. */
  leaseWaitMs?: number
  leasePollMs?: number
}

export interface MergeOwners {
  /** The workspace whose hold is not the one that was granted any more, if any.
   *  To ask again after the documents were read and before the first write. */
  lost(): WorkspaceKey | null
}

const LEASE_WAIT_MS = 3_000
const LEASE_POLL_MS = 100

/**
 * Throws `WriteAuthorityUnavailableError` (retryable) when the parent, or the
 * draft's lease, is not here; `MergeTwoOwnersError` when the parent is here and
 * the draft's slot is not. Writes nothing.
 */
export async function requireMergeOwners(options: MergeOwnersOptions): Promise<MergeOwners> {
  const { ownership, parent, draft } = options
  const parentAuthority = requireWriteAuthority(ownership, parent, { required: options.required })
  if (!ownership?.enabled) return { lost: () => null }

  // Both holds are read in ONE synchronous step, after the last await: a cell
  // that has just lost its only slot holds neither, and must not be told
  // "two servers".
  const judge = (): boolean => {
    if (!parentAuthority.stillHeld()) throw new WriteAuthorityUnavailableError('not-owner', parent)
    if (!ownership.ownsPartition(draft)) {
      // Not read yet: asking again changes that, unlike two slots.
      if (ownership.partitionFor?.(draft) === null) throw new WriteAuthorityUnavailableError('not-owner', draft)
      throw new MergeTwoOwnersError()
    }
    return ownership.owns(draft)
  }
  const deadline = Date.now() + (options.leaseWaitMs ?? LEASE_WAIT_MS)
  let leased = judge()
  if (!leased) {
    const { rows } = await options.db.query(
      'SELECT 1 FROM sync_workspace_ownership WHERE landscape_id = $1 AND version_id = $2',
      [draft.landscapeId, draft.versionId])
    leased = judge()
    while (!leased && rows.length > 0) {
      if (Date.now() >= deadline) throw new WriteAuthorityUnavailableError('not-owner', draft)
      await new Promise((resolve) => { setTimeout(resolve, options.leasePollMs ?? LEASE_POLL_MS) })
      leased = judge()
    }
  }

  // A cell holds one slot, so a slot lost and taken back shows in the parent's
  // token too, even for a draft that had no lease yet.
  const draftToken = leased ? ownership.fencingToken(draft) : null
  return {
    lost: () => {
      if (!parentAuthority.stillHeld()) return parent
      const same = ownership.ownsPartition(draft)
        && (!leased || (ownership.owns(draft) && ownership.fencingToken(draft) === draftToken))
      return same ? null : draft
    },
  }
}
