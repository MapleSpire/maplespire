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
 * The FROZEN result of an import's pipeline: what
 * `src/lib/import/serverPipeline.ts` returns, stored once in
 * `model_import_jobs.plan` and re-read by every later run of the job, so a
 * restart — even onto a newer server build — writes the same ids and the same
 * positions. Typed loosely on purpose: the server never interprets an entity
 * beyond its `id` (and a diagram's composition); the client types are the
 * authority and this module must not become a second copy of them.
 */

export interface PlanEntity {
  id: string
  [field: string]: unknown
}

export interface PlanDiagram extends PlanEntity {
  name: string
  type: string
  objectIds: string[]
  connectionIds: string[]
  groupIds: string[]
  parentObjectId?: string
}

export interface PlanFlow extends PlanEntity {
  diagramId: string
}

export interface PlanTag {
  tagId: string
  [field: string]: unknown
}

export interface ImportPlan {
  objects: PlanEntity[]
  connections: PlanEntity[]
  groups: PlanEntity[]
  tags: PlanTag[]
  diagrams: PlanDiagram[]
  flows: PlanFlow[]
  entryDiagramId: string | null
  warnings: unknown[]
  stats: Record<string, unknown>
  layoutChosen: Record<string, string>
  diagramDocs: Record<string, Record<string, unknown>>
}

/**
 * The plan without what cannot be there: `known` names entities of the model that it was made for, and
 * someone may have deleted some while it was laid out. What it holds in them, or draws of them, goes too.
 */
export function withoutDeleted(plan: ImportPlan, known: Readonly<Record<string, string>>, model: { objects: Record<string, unknown>; connections: Record<string, unknown> }): ImportPlan {
  const gone = new Set(Object.values(known).filter((id) => !Object.hasOwn(model.objects, id) && !Object.hasOwn(model.connections, id)))
  if (gone.size === 0) return plan
  const on = (entity: PlanEntity, ...fields: string[]) => fields.some((field) => gone.has((entity as unknown as Record<string, string>)[field]))
  for (let size = 0; size !== gone.size;) {
    size = gone.size
    for (const object of plan.objects) if (on(object, 'parentId')) gone.add(object.id)
  }
  for (const connection of plan.connections) if (on(connection, 'fromId', 'toId')) gone.add(connection.id)
  const kept = <T extends object>(entity: T): T => Object.fromEntries(Object.entries(entity).flatMap(([field, value]: [string, unknown]) => {
    if (field === 'parentObjectId' && gone.has(value as string)) return []
    return [[field, (field === 'objectIds' || field === 'connectionIds') && Array.isArray(value) ? value.filter((id: string) => !gone.has(id)) : value]]
  })) as T
  const there = (entity: PlanEntity) => !gone.has(entity.id)
  return {
    ...plan, objects: plan.objects.filter(there), connections: plan.connections.filter(there), groups: plan.groups.map(kept), diagrams: plan.diagrams.map(kept),
    diagramDocs: Object.fromEntries(Object.entries(plan.diagramDocs).map(([id, doc]) => [id, kept(doc)])),
  }
}

export interface PlanCounts {
  objects: number
  connections: number
  groups: number
  diagrams: number
  flows: number
}

export function planCounts(plan: ImportPlan): PlanCounts {
  return {
    objects: plan.objects.length,
    connections: plan.connections.length,
    groups: plan.groups.length,
    diagrams: plan.diagrams.length,
    flows: plan.flows.length,
  }
}

/** Diagrams the layout portfolio left on the custom engine: a
 * fallback the user is told about, never a silent one. */
export function layoutFallbacks(plan: ImportPlan): number {
  return Object.values(plan.layoutChosen ?? {}).filter((chosen) => chosen === 'custom').length
}

/** A plan read back from the database is checked before anything is written
 * from it: a row edited by hand, or written by a build with another shape,
 * must refuse, not write half a model. */
export function assertImportPlan(value: unknown): asserts value is ImportPlan {
  const plan = value as Partial<ImportPlan> | null
  const arrays = ['objects', 'connections', 'groups', 'tags', 'diagrams', 'flows'] as const
  if (!plan || typeof plan !== 'object') throw new Error('import plan: not an object')
  for (const key of arrays) {
    if (!Array.isArray(plan[key])) throw new Error(`import plan: ${key} is not a list`)
  }
  if (!plan.diagramDocs || typeof plan.diagramDocs !== 'object') throw new Error('import plan: no diagramDocs')
  for (const diagram of plan.diagrams!) {
    if (typeof diagram?.id !== 'string' || !plan.diagramDocs[diagram.id]) {
      throw new Error(`import plan: diagram ${String(diagram?.id)} has no document content`)
    }
  }
}
