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
import { roConnection, roObject } from './queries.js'
import type { Queryable } from './types.js'

/**
 * PROTOTYPE: the
 * age of a single-entity answer, sent only to a client that asks (`?age=1`).
 * No client asks today.
 *
 * It ORDERS two answers of the same workspace and era: a strictly lower
 * generation was read earlier. It never says that an answer is up to date, nor
 * that a given write is in it. In particular it does not expose the overlay
 * batch acknowledgements: `projected` is written on paths where the batch's
 * value is not in the rows.
 */
export interface ReadAge {
  v: 1
  /** The workspace READ: a sparse draft is answered from its base version. */
  landscapeId: string
  versionId: string
  /** Generations compare only within one era: the database, the state table and
   * the PostgreSQL start. A restart changes it, which loses the order and
   * proves nothing false. Absent with `generation`: not proven. */
  era?: string
  generation?: number
}

type EntityKind = 'object' | 'connection'
type Json = Record<string, unknown>

const TABLE = { object: 'ro_objects', connection: 'ro_connections' } as const

/**
 * ONE statement, therefore one snapshot: a projection commits its rows and its
 * generation together, so the generation read here is that of the row read here.
 * Two statements could pair an old row with a newer generation.
 */
async function entityWithAge(
  db: Queryable, key: WorkspaceKey, kind: EntityKind, id: string,
): Promise<{ data: Json; age: ReadAge } | undefined> {
  const { rows } = await db.query<{ data: Json; generation: string | null; era: string | null }>(
    `SELECT entity.data,
            state.projected_generation::text AS generation,
            (SELECT oid FROM pg_database WHERE datname = current_database())::text
              || ':' || state.tableoid::text
              || ':' || (extract(epoch FROM pg_postmaster_start_time()) * 1000000)::bigint::text AS era
       FROM ${TABLE[kind]} entity
       LEFT JOIN read_model_projection_state state
         ON state.landscape_id = entity.landscape_id AND state.version_id = entity.version_id
      WHERE entity.landscape_id = $1 AND entity.version_id = $2 AND entity.id = $3`,
    [key.landscapeId, key.versionId, id],
  )
  const row = rows[0]
  if (!row) return undefined
  const age: ReadAge = { v: 1, landscapeId: key.landscapeId, versionId: key.versionId }
  // No state row, or never projected: nothing is proven, and a zero would read as a proof.
  const generation = Number(row.generation ?? 0)
  if (row.era && Number.isSafeInteger(generation) && generation > 0) {
    age.era = row.era
    age.generation = generation
  }
  return { data: row.data, age }
}

/** The body of GET /api/model/object/:id and /connection/:id; undefined is the
 * route's 404. Without `age=1`: the query and the body from before this option. */
export async function modelEntityBody(
  db: Queryable, key: WorkspaceKey, kind: EntityKind, id: string, ageParam: unknown,
): Promise<Json | undefined> {
  if (ageParam !== '1') {
    const data = await (kind === 'object' ? roObject : roConnection)(db, key, id)
    return data && { [kind]: data }
  }
  const read = await entityWithAge(db, key, kind, id)
  return read && { [kind]: read.data, age: read.age }
}
