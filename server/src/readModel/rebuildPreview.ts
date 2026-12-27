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
 * What the rows of an ordinary workspace would become if it were
 * rebuilt now from what storage holds. The projector's own extraction and cold
 * build, on ephemeral repos that cannot write and into TEMPORARY tables
 * (`staticColdBuild.ts`'s shadow), then a comparison with the served rows.
 * Nothing is written.
 *
 * WHERE A DIFFERENCE COMES FROM. A row does not record the document it was
 * read from, so three answers, never a guess:
 *  - `incomplete`: the rebuilt value is read from an incomplete document;
 *  - `possible`: an incomplete document could have held a later value, or the
 *    row itself (its shard is listed after the one the value now comes from,
 *    the row is in no document, or the shard lists may be short);
 *  - `catch-up`: no incomplete document can be the cause.
 */

import type { StorageAdapterInterface } from '@automerge/automerge-repo'
import type { Pool, PoolClient } from 'pg'
import { coldBuildReadModel, type WorkspaceKey } from './projector.js'
import { extractModelEntities, metaDocumentIdOf } from './projectorService.js'
import { createShadow, liveSchemaOf, qualified } from './staticColdBuild.js'
import { readOnlyStorage, readStoredDocuments } from './storedDocuments.js'

export type DifferenceOrigin = 'incomplete' | 'possible' | 'catch-up'
export interface RowDifference {
  kind: 'object' | 'connection' | 'group' | 'diagram'
  id: string
  change: 'gone' | 'changed' | 'new'
  origin: DifferenceOrigin
  /** For `changed`: the fields whose value differs. */
  fields: Array<{ name: string; served: unknown; rebuilt: unknown }>
  name: string
}
export interface RebuildPreview {
  differences: RowDifference[]
  servedRows: number
  /** Documents the workspace lists and storage cannot open at all. */
  unreadable: string[]
}

const TABLES = { object: 'ro_objects', connection: 'ro_connections', group: 'ro_groups', diagram: 'ro_diagrams' } as const
type Kind = keyof typeof TABLES
const DOCUMENT_TIMEOUT_MS = 30_000

export async function previewRebuild(options: {
  pool: Pool
  storage: StorageAdapterInterface
  key: WorkspaceKey
  rootUrl: string
  incomplete: ReadonlySet<string>
}): Promise<RebuildPreview> {
  const { pool, key, incomplete } = options
  const storage = readOnlyStorage(options.storage)
  const idOf = (url: string) => metaDocumentIdOf(url) ?? url
  const registries = new Map<string, Record<string, unknown> | null>()
  const read = async (url: string) => {
    for await (const { doc } of readStoredDocuments(storage, [idOf(url)], 1, DOCUMENT_TIMEOUT_MS)) return doc
    return null
  }
  const root = await read(options.rootUrl)
  const model = await extractModelEntities((root ?? undefined) as Parameters<typeof extractModelEntities>[0], async (url) => {
    const doc = await read(url)
    registries.set(url, doc)
    return doc ?? undefined
  })

  // Which listed document each rebuilt value is read from: the last that has it.
  const lists: Record<Kind, Array<{ url: string; ids: Iterable<string> }>> = {
    object: model.objectShardUrls.map((url) => ({ url, ids: innerIds(model.objectsByShardUrl.get(url)) })),
    connection: model.connectionShardUrls.map((url) => ({ url, ids: innerIds(model.connectionsByShardUrl.get(url)) })),
    group: [],
    diagram: model.registryShardUrls.map((url) => ({ url, ids: innerIds(registries.get(url)?.diagrams) })),
  }
  const rootIncomplete = incomplete.has(idOf(options.rootUrl))
  const metaUrl = typeof root?.modelMetaUrl === 'string' ? root.modelMetaUrl : null
  const metaIncomplete = metaUrl !== null && incomplete.has(idOf(metaUrl))
  const originOf = (kind: Kind) => {
    const listed = lists[kind]
    const last = listed.reduce((at, { url }, index) => (incomplete.has(idOf(url)) ? index : at), -1)
    const winner = new Map<string, number>()
    listed.forEach(({ ids }, index) => { for (const id of ids) winner.set(id, index) })
    const listsMayBeShort = rootIncomplete || (metaIncomplete && kind !== 'diagram')
    return (id: string): DifferenceOrigin => {
      if (kind === 'group' && metaIncomplete) return 'incomplete'
      const at = winner.get(id)
      if (at !== undefined && incomplete.has(idOf(listed[at]!.url))) return 'incomplete'
      return listsMayBeShort || (at ?? -1) < last ? 'possible' : 'catch-up'
    }
  }

  const client = await pool.connect()
  try {
    const schema = await liveSchemaOf(client)
    await createShadow(client, schema)
    await client.query('BEGIN')
    await coldBuildReadModel(client, key, null, model.objects, model.connections, model.groups, model.diagrams)
    const differences: RowDifference[] = []
    let servedRows = 0
    for (const kind of Object.keys(TABLES) as Kind[]) {
      const compared = await compare(client, schema, TABLES[kind], key)
      servedRows += compared.served
      const origin = originOf(kind)
      for (const row of compared.rows) {
        differences.push({
          kind, id: row.id, name: String((row.served ?? row.rebuilt)?.name ?? ''),
          change: !row.rebuilt ? 'gone' : !row.served ? 'new' : 'changed',
          // A row that appears takes nothing away, whatever document it is in.
          origin: row.served ? origin(row.id) : 'catch-up',
          fields: row.served && row.rebuilt ? changedFields(row.served, row.rebuilt) : [],
        })
      }
    }
    return {
      differences, servedRows,
      unreadable: model.defects.filter(({ kind }) => kind === 'document-unreadable').map(({ url }) => url ?? options.rootUrl),
    }
  } finally {
    // Destroyed, never given back: its temporary tables hide the real ones.
    client.release(true)
  }
}

function innerIds(map: unknown): string[] {
  return Object.values((map ?? {}) as Record<string, { id?: unknown }>).map((entity) => String(entity?.id))
}

type Row = Record<string, unknown>

async function compare(client: PoolClient, schema: string, table: string, key: WorkspaceKey): Promise<{ served: number; rows: Array<{ id: string; served: Row | null; rebuilt: Row | null }> }> {
  const params = [key.landscapeId, key.versionId]
  // The entity as it was saved. Derived columns follow it.
  const side = (from: string) => `SELECT id, data FROM ${from} WHERE landscape_id = $1 AND version_id = $2`
  const live = qualified(schema, table)
  const { rows } = await client.query<{ id: string; served: Row | null; rebuilt: Row | null }>(
    `SELECT COALESCE(served.id, rebuilt.id) AS id,
       served.data AS served,
       rebuilt.data AS rebuilt
     FROM (${side(live)}) served FULL JOIN (${side(`pg_temp.${table}`)}) rebuilt ON rebuilt.id = served.id
     WHERE served.data IS DISTINCT FROM rebuilt.data
     ORDER BY 1`,
    params,
  )
  const count = await client.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${live} WHERE landscape_id = $1 AND version_id = $2`, params)
  return { served: count.rows[0]!.n, rows }
}

function changedFields(served: Row, rebuilt: Row): RowDifference['fields'] {
  return [...new Set([...Object.keys(served), ...Object.keys(rebuilt)])].sort()
    .filter((name) => JSON.stringify(served[name]) !== JSON.stringify(rebuilt[name]))
    .map((name) => ({ name, served: served[name], rebuilt: rebuilt[name] }))
}
