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

import type { DocHandle } from '@automerge/automerge-repo'
import { envNumber } from './envNumber.js'
import { emptyMonolithModel } from './modelCollections.js'
import { buildModelMeta } from './modelMeta.js'
import { buildEmptyRootShape } from './rootShape.js'

/**
 * The documents of a new workspace: a root, a model split into shards with its
 * two overlay write heads, a registry, and one DiagramDoc per diagram. Shared by
 * the default workspace (`ensureRootDoc`), a landscape made from the menu and a
 * first login (`createEmptyRoot`). Copies (`forkRoot`, sparse drafts) and the
 * organization and performance seeds build their own. While the default
 * workspace had its own copy, it was created without `modelMetaUrl`, so every
 * client opened it in the old boot mode, whatever its flags.
 *
 * Publishes nothing and flushes nothing: the caller makes the documents durable,
 * then publishes the root's url.
 */

export type EntityMap = Record<string, unknown>

/** A diagram to create: its DiagramDoc, and its registry entry minus `docUrl`. */
export interface WorkspaceDiagram {
  meta: {
    id: string
    name: unknown
    type: unknown
    parentObjectId?: string
    objectIds: string[]
    connectionIds: string[]
    groupIds: string[]
  }
  doc: Record<string, unknown>
}

/** What a workspace holds at birth. An absent collection is empty. */
export interface WorkspaceContent {
  model: {
    objects?: EntityMap
    connections?: EntityMap
    groups?: EntityMap
    domains?: EntityMap
    tagSnapshots?: EntityMap
    decisionRecords?: EntityMap
  }
  diagrams: readonly WorkspaceDiagram[]
}

export type CreateDocument = <T extends object>(value: T) => DocHandle<T>

/** Entities per base shard. Same knob and default as `readModel/compaction.ts`. */
function modelShardSize(): number {
  return envNumber('AM_MODEL_SHARD_SIZE', { fallback: 512, minimum: 1, maximum: 100_000, integer: true })
}

/** Diagrams per registry shard. */
function registryShardSize(): number {
  return envNumber('AM_SHARD_SIZE', { fallback: 200, minimum: 1, maximum: 100_000, integer: true })
}

function chunk(entries: EntityMap, size: number): EntityMap[] {
  const all = Object.entries(entries)
  const out: EntityMap[] = []
  for (let at = 0; at < all.length; at += size) out.push(Object.fromEntries(all.slice(at, at + size)))
  return out
}

export async function createWorkspaceDocuments(
  createDocument: CreateDocument,
  content: WorkspaceContent = { model: {}, diagrams: [] },
): Promise<DocHandle<object>> {
  const create = async <T extends object>(value: T): Promise<DocHandle<T>> => {
    const handle = createDocument(value)
    await handle.whenReady()
    return handle
  }
  const { model, diagrams } = content

  const root = await create<object>(buildEmptyRootShape())
  // Always EMPTY: readers from before sharding await `modelUrl`, every other
  // reader follows `modelMetaUrl`.
  const monolith = await create(emptyMonolithModel())

  const registry: EntityMap = {}
  for (const { meta, doc } of diagrams) {
    const diagram = await create(doc)
    registry[meta.id] = {
      id: meta.id,
      name: meta.name,
      type: meta.type,
      docUrl: diagram.url,
      objectIds: meta.objectIds,
      connectionIds: meta.connectionIds,
      groupIds: meta.groupIds,
      // Only when present: Automerge maps reject `undefined` values.
      ...(meta.parentObjectId !== undefined ? { parentObjectId: meta.parentObjectId } : {}),
    }
  }

  // Content goes in base shards; the write heads start empty, because every
  // later edit is written into them.
  const objectShardUrls: string[] = []
  for (const objects of chunk(model.objects ?? {}, modelShardSize())) {
    objectShardUrls.push((await create({ objects })).url)
  }
  const connectionShardUrls: string[] = []
  for (const connections of chunk(model.connections ?? {}, modelShardSize())) {
    connectionShardUrls.push((await create({ connections })).url)
  }
  // UNCONDITIONAL: a monolith sharded later by the browser gets a ModelMeta with
  // no write heads and cannot durably hold an object. `buildModelMeta` makes the
  // heads impossible to omit. `writeBatchIds` from birth: the client's first push
  // created it lazily, so two people's first edits on a new landscape each
  // created a list and Automerge kept one — the other batch id vanished
  // (`server/qa/loadUsersCore.mjs` records the fresh head's shape; the
  // one-list-survives merge is measured in modelMeta.test.ts).
  const objectHead = await create({ objects: {}, writeBatchIds: [] as string[] })
  const connectionHead = await create({ connections: {}, writeBatchIds: [] as string[] })
  const modelMeta = await create(buildModelMeta({
    objectShardUrls,
    connectionShardUrls,
    objectWriteHead: objectHead.url,
    connectionWriteHead: connectionHead.url,
    groups: model.groups,
    domains: model.domains,
    tagSnapshots: model.tagSnapshots,
    decisionRecords: model.decisionRecords,
  }))

  const shardUrls: string[] = []
  const registryPages = chunk(registry, registryShardSize())
  for (const page of registryPages.length > 0 ? registryPages : [{}]) {
    shardUrls.push((await create({ diagrams: page })).url)
  }

  root.change((r) => {
    const mutable = r as { modelUrl: string; shardUrls: string[]; modelMetaUrl?: string }
    mutable.modelUrl = monolith.url
    mutable.shardUrls = shardUrls
    mutable.modelMetaUrl = modelMeta.url
  })
  return root
}
