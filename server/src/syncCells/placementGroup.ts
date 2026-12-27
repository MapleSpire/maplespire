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

/**
 * A DRAFT SITS IN ITS PARENT'S PARTITION SLOT, so that a merge or
 * a diff finds both halves on one cell. The slot of a workspace is the slot of
 * its GROUP: the durable `versions.placement_group_version_id` for a draft
 * (`db/versionsPlacementGroup.ts`), itself for anything else.
 *
 * Only above one partition. At one slot no `PlacementGroups` exists, and every
 * statement and answer is what it was before.
 *
 * ## What is not known is not hashed
 *
 * The slot is read synchronously (`placementSeamIsSynchronous.ts`), so the
 * group must already be in memory. A workspace this process has not read yet is
 * UNKNOWN: hashing it by its own id would name a cell that is not its owner,
 * and two processes, one that knows and one that does not, would name two.
 * Unknown belongs to nobody and is answered by a retryable refusal.
 *
 * ## Learned by every read of the row, never forgotten
 *
 * The doors resolve a workspace in PostgreSQL before they place it: that read
 * brings the group too. The census of the coordinator brings all the active
 * ones. A group never changes after the INSERT, so an entry cannot be stale and
 * no invalidation removes it. Ids are not reused.
 */

/** The catalogue columns that name a workspace's group. */
export interface PlacementGroupRow {
  landscapeId: string
  versionId: string
  kind: string
  group: string | null
}

/** Refused, not unplaced: like `WorkspacePlacementLoadingError`, for one workspace. */
export class PlacementGroupUnknownError extends Error {
  constructor(workspace: WorkspaceKey) {
    super(`The placement group of ${workspace.landscapeId}/${workspace.versionId} has not been read`)
    this.name = 'PlacementGroupUnknownError'
  }
}

export class PlacementGroups {
  /** By landscape, then version. */
  private readonly groups = new Map<string, Map<string, string>>()

  /** False for a draft whose row names no group: it stays unknown. */
  learn(row: PlacementGroupRow): boolean {
    const group = row.kind === 'draft' ? row.group : row.versionId
    if (!group) return false
    let landscape = this.groups.get(row.landscapeId)
    if (!landscape) this.groups.set(row.landscapeId, landscape = new Map())
    landscape.set(row.versionId, group)
    return true
  }

  knows(workspace: WorkspaceKey): boolean {
    return this.groups.get(workspace.landscapeId)?.has(workspace.versionId) ?? false
  }

  /** The workspace whose slot this one shares. Throws while it is unknown. */
  of(workspace: WorkspaceKey): WorkspaceKey {
    const group = this.groups.get(workspace.landscapeId)?.get(workspace.versionId)
    if (group === undefined) throw new PlacementGroupUnknownError(workspace)
    return group === workspace.versionId ? workspace : { landscapeId: workspace.landscapeId, versionId: group }
  }
}

/**
 * The groups that the reads made through one pool must teach. A process has
 * several pools (`index.ts` gives the coordinator its own), so they are bound
 * by hand; a pool nobody bound teaches nothing, which is the one-slot case.
 */
const byPool = new WeakMap<object, PlacementGroups>()

export function bindPlacementGroups(pool: object, groups: PlacementGroups | null): void {
  if (groups) byPool.set(pool, groups)
}

export function placementGroupsOf(pool: object): PlacementGroups | null {
  return byPool.get(pool) ?? null
}

/** Null at one partition: nothing is read, nothing is applied. */
export function createPlacementGroups(pool: object, partitionCount: number): PlacementGroups | null {
  if (partitionCount <= 1) return null
  const groups = placementGroupsOf(pool) ?? new PlacementGroups()
  bindPlacementGroups(pool, groups)
  return groups
}
