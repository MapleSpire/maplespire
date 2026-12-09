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

import type { WorkspaceKey } from './projector.js'
import type { Queryable } from './types.js'

export type StaticMembershipKind =
  | 'diagram_object'
  | 'diagram_group'
  | 'diagram_connection'
  | 'group_object'
  | 'connection_flow'
  /** Which diagrams a registry SHARD carries. The owner is the shard's
   * document id, so the reconciliation of a write head can compute what left
   * THAT shard without ever looking at the rest of the workspace. */
  | 'registry_shard_diagram'

export interface StaticMembershipValue {
  entityId: string
  auxiliaryId?: string
}

/** Replace one owner's compact membership delta. Values missing from the new
 * snapshot become tombstones, so removals from an immutable baseline remain
 * explicit and replayable. */
export async function recordStaticMembershipSnapshot(
  db: Queryable,
  key: WorkspaceKey,
  kind: StaticMembershipKind,
  ownerId: string,
  generation: number,
  previous: readonly StaticMembershipValue[],
  current: readonly StaticMembershipValue[],
): Promise<void> {
  const id = (value: StaticMembershipValue) => `${value.entityId}\u0000${value.auxiliaryId ?? ''}`
  const previousMap = new Map(previous.map((value) => [id(value), value]))
  const currentMap = new Map(current.map((value) => [id(value), value]))
  const rows = [...new Set([...previousMap.keys(), ...currentMap.keys()])].map((keyValue) => {
    const value = currentMap.get(keyValue) ?? previousMap.get(keyValue)!
    return {
      entityId: value.entityId,
      auxiliaryId: value.auxiliaryId ?? '',
      tombstone: !currentMap.has(keyValue),
    }
  })
  if (!rows.length) return
  await db.query(
    `INSERT INTO read_model_static_membership_deltas (
       landscape_id, version_id, membership_kind, owner_id, entity_id,
       auxiliary_id, tombstone, generation, updated_at
     )
     SELECT $2, $3, $4, $5, item."entityId", item."auxiliaryId",
            item.tombstone, $6, now()
     FROM jsonb_to_recordset($1::jsonb) AS item(
       "entityId" text, "auxiliaryId" text, tombstone boolean
     )
     ON CONFLICT (
       landscape_id, version_id, membership_kind, owner_id, entity_id, auxiliary_id
     ) DO UPDATE SET
       tombstone = EXCLUDED.tombstone,
       generation = EXCLUDED.generation,
       updated_at = now()`,
    [JSON.stringify(rows), key.landscapeId, key.versionId, kind, ownerId, generation],
  )
}

