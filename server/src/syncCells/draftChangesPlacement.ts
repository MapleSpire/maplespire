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
import type { WriteAuthorityOwnership } from './writeAuthority.js'

/**
 * `GET …/drafts/:id/changes` ON THIS CELL.
 *
 * The diff is read from this process's Repo, and may repair the draft's root:
 * both belong to the draft's owner. A cell without the draft answers an old
 * diff, "no changes" included.
 *
 * It refuses only what a router placed here (`routed`): previously nothing
 * places this route, so an unmarked request may land on the cell that does not
 * hold the slot, and refusing it would break the diff on the shipped stack.
 * Merged and discarded drafts have no owner: any cell reads and repairs them.
 */
export type DraftChangesPlacement =
  | { kind: 'refuse'; body: { error: string; retryable: true } }
  /** `repair`: may this cell repair the draft's root before reading it? */
  | { kind: 'serve'; repair: boolean }

export function placeDraftChanges(options: {
  ownership: WriteAuthorityOwnership | null
  ownershipRequired: boolean
  routed: boolean
  draft: WorkspaceKey
  active: boolean
}): DraftChangesPlacement {
  const { ownership } = options
  const holds = ownership ? !ownership.enabled || ownership.owns(options.draft) : !options.ownershipRequired
  if (!holds && options.routed && options.active) {
    return {
      kind: 'refuse',
      body: { error: ownership ? 'workspace owner unavailable' : 'sync-cell ownership warming up', retryable: true },
    }
  }
  return { kind: 'serve', repair: holds || !options.active }
}

/** The draft's root needs a repair this cell may not make. Read as it is, it
 *  would give an empty draft, so a diff that deletes the whole model. */
export const DRAFT_ROOT_NEEDS_OWNER = {
  error: 'this draft must be repaired by the server that holds it before its changes can be read',
  retryable: true,
} as const
