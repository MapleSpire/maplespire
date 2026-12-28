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

import { pool } from './db.js'
import type { WorkspaceContent, WorkspaceDiagram } from './workspaceDocuments.js'

/**
 * One-time migration of the legacy flat `entities` table into Automerge. Runs
 * server-side, when the default workspace is first created — so it uses the
 * server's already-merged union of every client's data and there is no
 * client-side race. This file only READS the table; `createWorkspaceDocuments`
 * writes the result, split like every other workspace.
 *
 *  - shared model entities (object/connection/group/domain/decisionRecord)
 *    → id-keyed collections; legacy Tag rows are deliberately discarded and the
 *    governed catalog seed supplies fresh identities;
 *  - each diagram → its own DiagramDoc (settings + composition + layouts +
 *    its comments/flows) and a registry entry.
 */

interface EntityRow {
  id: string
  type: string
  data: Record<string, unknown>
}

type Entity = Record<string, unknown> & { id: string }

function mapById(items: Entity[]): Record<string, Entity> {
  const out: Record<string, Entity> = {}
  for (const e of items) out[e.id] = e
  return out
}

/** The legacy content, or null when the table is empty. */
export async function readLegacyEntities(): Promise<WorkspaceContent | null> {
  const { rows } = await pool.query<EntityRow>('SELECT id, type, data FROM entities')
  if (rows.length === 0) return null

  const of = (type: string): Entity[] =>
    rows.filter((r) => r.type === type).map((r) => ({ id: r.id, ...r.data }))

  const objects = of('object')
  const connections = of('connection')
  const groups = of('group')
  const domains = of('domain')
  const decisionRecords = of('decisionRecord')
  const diagrams = of('diagram')
  const comments = of('comment')
  const flows = of('flow')

  const placed: WorkspaceDiagram[] = diagrams.map((dg) => {
    const { id, layouts, ...fields } = dg
    // Carry composition into the shard meta so stubs are accurate without
    // loading the full DiagramDoc. The diagram entity rows store these as arrays.
    const parentObjectId = typeof dg.parentObjectId === 'string' ? dg.parentObjectId : undefined
    return {
      meta: {
        id,
        name: dg.name,
        type: dg.type,
        ...(parentObjectId !== undefined ? { parentObjectId } : {}),
        objectIds: Array.isArray(dg.objectIds) ? (dg.objectIds as string[]) : [],
        connectionIds: Array.isArray(dg.connectionIds) ? (dg.connectionIds as string[]) : [],
        groupIds: Array.isArray(dg.groupIds) ? (dg.groupIds as string[]) : [],
      },
      doc: {
        ...fields,
        layouts: layouts ?? {},
        comments: mapById(comments.filter((c) => c.diagramId === id)),
        flows: mapById(flows.filter((f) => f.diagramId === id)),
        checkpoints: [],
      },
    }
  })

  console.log(
    `Migrating ${rows.length} legacy entities into Automerge: ` +
      `${objects.length} objects, ${diagrams.length} diagrams`
  )
  return {
    model: {
      objects: mapById(objects),
      connections: mapById(connections),
      groups: mapById(groups),
      domains: mapById(domains),
      decisionRecords: mapById(decisionRecords),
    },
    diagrams: placed,
  }
}
