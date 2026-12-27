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

import { isDeepStrictEqual } from 'node:util'
import { isValidAutomergeUrl, type AutomergeUrl, type DocHandle, type Repo } from '@automerge/automerge-repo'
import { changeEntity } from '../ai/core/entityUpdates.js'
import {
  clonePlain, createModelEntities, deleteModelEntities, stripIdsFromAllDiagrams, writeInlineEntities, type EntityColl,
} from '../ai/core/modelOps.js'
import { AiToolError } from '../ai/core/toolContext.js'
import { findReadyDocument } from '../automergeRepoCompat.js'
import { changeNoted, withWriteLedger } from '../durableWrites.js'
import { withMetaUrlView } from '../modelMetaUrls.js'
import type { OverlayMetaLike } from '../overlaySegments.js'
import type { WorkspaceKey } from '../rbac/docScope.js'
import type { Queryable } from '../readModel/types.js'
import type { AppModel, EntityPatch, ModelChanges } from './types.js'

/** Someone wrote the same field while this pass was computed: the next pass sees both. */
export class ModelMovedError extends Error {
  /** The same, with the name of the item: for the screen, and not for the logs. */
  readonly shown: string
  constructor(id: string, field: string, item: Json = {}) {
    const say = (what: unknown) => `${field} of ${what} changed while the sync was reading`
    super(say(id))
    this.name = 'ModelMovedError'
    this.shown = say(`"${item.name || item.label || id}"`)
  }
}

type Json = Record<string, unknown>
type Holder = Partial<Record<EntityColl | 'tagSnapshots' | 'groups', Record<string, Json>>>
interface MetaLike extends OverlayMetaLike, Pick<Holder, 'tagSnapshots' | 'groups'> {
  objectShardUrls?: string[]
  connectionShardUrls?: string[]
  deletedObjectIds?: string[]
  deletedConnectionIds?: string[]
}

export interface WriteChangesArgs {
  repo: Repo
  db: Queryable
  rootUrl: string
  workspace: WorkspaceKey
  changes: ModelChanges
  /** Tells the objects of `changes.remove` from its connections. */
  isObject: (id: string) => boolean
  /** The model that the changes were computed from, and as it is now. */
  app: AppModel
  readModel: () => Promise<AppModel>
  /** Asked before each step that writes. Throws when this run must stop. */
  checkpoint: () => Promise<void>
  /** The same, without the database: asked before each change. A change made after
   * the workspace went to another server stays in memory, although storage refuses it. */
  mayChange: () => void
}

/** One link waits at a time: a save that never ends must not stop them all. Giving up cancels no save, and the next run waits again. */
const STORED_WITHIN_MS = 60_000

/**
 * Answers once the whole model is stored. Found in memory does not mean stored: a run that stopped, or that storage refused,
 * left its changes there. The next one finds both sides equal, and what it then keeps would outlive the model that a restart reads.
 */
export async function confirmModel({ repo, rootUrl, mayChange }: Pick<WriteChangesArgs, 'repo' | 'rootUrl' | 'mayChange'>): Promise<void> {
  await withWriteLedger(repo, async (confirm) => {
    const { holder, sharded } = await holderOf(repo, rootUrl)
    changeNoted(holder, () => {})
    for (const url of sharded ? modelShards(holder) : []) changeNoted(await findReadyDocument<Holder>(repo, url), () => {})
    await confirm()
  }, STORED_WITHIN_MS, mayChange)
}

/**
 * Writes the changes of one pass, if any, and answers once the whole model is stored
 * (`durableWrites.ts`): what the pass keeps of the model must not be ahead of it.
 * Running it again with the same changes gives the same model.
 *
 * A field changes alone, inside the entity that the current write segment holds,
 * as the browser does it (`writeEditsShards` in `src/lib/automerge/bridge.ts`):
 * a user who edits another field of the same object loses nothing. An entity
 * that the segment does not hold yet is copied there whole, also like the browser.
 */
export async function writeModelChanges(args: WriteChangesArgs): Promise<void> {
  await withWriteLedger(args.repo, async (confirm) => {
    await writeNoted(args)
    await confirm()
  }, STORED_WITHIN_MS, args.mayChange)
  await confirmModel(args)
}

async function holderOf(repo: Repo, rootUrl: string): Promise<{ holder: DocHandle<MetaLike & Holder>; sharded: boolean }> {
  const root = (await findReadyDocument<{ modelUrl?: string; modelMetaUrl?: string }>(repo, rootUrl)).doc()
  const sharded = Boolean(root?.modelMetaUrl && isValidAutomergeUrl(root.modelMetaUrl))
  const url = sharded ? root!.modelMetaUrl! : root?.modelUrl
  if (!url || !isValidAutomergeUrl(url)) throw new Error('the workspace has no model document')
  return { holder: await findReadyDocument<MetaLike & Holder>(repo, url), sharded }
}

async function writeNoted({ repo, db, rootUrl, workspace, changes, isObject, app, readModel, checkpoint }: WriteChangesArgs): Promise<void> {
  const { holder } = await holderOf(repo, rootUrl)
  const known = holder.doc()?.tagSnapshots ?? {}
  const tags = Object.fromEntries(Object.entries(changes.newTags).filter(([id]) => !Object.hasOwn(known, id)))
  await checkpoint()
  await writeInlineEntities(repo, rootUrl, 'tagSnapshots', tags)
  await createModelEntities(repo, rootUrl, 'objects', changes.newObjects, workspace)
  await checkpoint()
  await createModelEntities(repo, rootUrl, 'connections', changes.newConnections, workspace)
  for (const [collection, patches] of [['objects', changes.objects], ['connections', changes.connections]] as const) {
    for (const [id, patch] of Object.entries(patches)) {
      await checkpoint()
      // What is checked is what is replaced: both are done in one step, on the element as it is.
      await changeEntity({ repo, db, rootUrl, workspace }, collection, id, (current) => {
        if (!current) throw new ModelMovedError(id, 'existence')
        check(id, current, patch)
        patchInPlace(current, patch)
        return { next: current }
      }).catch((error: unknown) => {
        // It kept moving: the next pass sees it as it is.
        throw error instanceof AiToolError ? new ModelMovedError(id, 'something') : error
      })
    }
  }
  if (changes.remove.length > 0) {
    // Reading the diagrams may take a while. After it, the check and the deletion follow each other at once:
    // a deletion that stopped half way would leave an item that is on no diagram any more.
    await readDiagramsOf(repo, rootUrl, changes.remove)
    await checkpoint()
    checkRemoval(changes.remove, app, await readModel())
    await removeEntities(repo, rootUrl, holder, changes.remove, isObject)
  }
}

function modelShards(meta: DocHandle<MetaLike & Holder>): AutomergeUrl[] {
  const { objectShardUrls = [], connectionShardUrls = [] } = withMetaUrlView(meta.doc() as MetaLike)
  return [...new Set([...objectShardUrls, ...connectionShardUrls])].filter((url) => isValidAutomergeUrl(url))
}

function check(id: string, current: Json, { expect }: EntityPatch): void {
  for (const [field, value] of Object.entries(expect)) {
    const held = current[field] === undefined ? null : clonePlain(current[field])
    if (!isDeepStrictEqual(held, value)) throw new ModelMovedError(id, field, current)
  }
}

/** What someone edited, or put inside, since the question was answered does not go. */
function checkRemoval(ids: readonly string[], then: AppModel, now: AppModel): void {
  const removed = new Set(ids)
  const [before, current] = [then, now].map(({ objects, connections }) => ({ ...objects, ...connections }) as Record<string, Json>)
  for (const [id, entity] of Object.entries(current)) {
    if (removed.has(id)) {
      if (!isDeepStrictEqual(entity, before[id])) throw new ModelMovedError(id, 'something', entity)
    } else if (['parentId', 'fromId', 'toId'].some((end) => removed.has(entity[end] as string))) throw new ModelMovedError(id, 'place', entity)
  }
}

function patchInPlace(entity: Json, { set }: EntityPatch): void {
  for (const [field, value] of Object.entries(set)) {
    if (value === null) delete entity[field]
    else entity[field] = clonePlain(value)
  }
}

/** Brings into memory the diagrams that show one of these. */
async function readDiagramsOf(repo: Repo, rootUrl: string, ids: readonly string[]): Promise<void> {
  const drop = new Set(ids)
  type Shard = { diagrams?: Record<string, { objectIds?: string[]; connectionIds?: string[]; docUrl?: string }> }
  const root = (await findReadyDocument<{ shardUrls?: string[] }>(repo, rootUrl)).doc()
  for (const shardUrl of (root?.shardUrls ?? []).filter(isValidAutomergeUrl)) {
    const { diagrams = {} } = (await findReadyDocument<Shard>(repo, shardUrl)).doc() ?? {}
    for (const { objectIds = [], connectionIds = [], docUrl } of Object.values(diagrams)) {
      if (docUrl && isValidAutomergeUrl(docUrl) && [...objectIds, ...connectionIds].some((id) => drop.has(id))) await findReadyDocument(repo, docUrl)
    }
  }
}

/** Objects and connections, out of the model, of the diagrams and of the groups. */
async function removeEntities(
  repo: Repo, rootUrl: string, holder: DocHandle<MetaLike & Holder>, ids: string[], isObject: (id: string) => boolean,
): Promise<void> {
  // The entities go last: while they are there, a run that stopped is done again.
  await stripIdsFromAllDiagrams(repo, rootUrl, ids)
  const gone = new Set(ids)
  const groups = Object.entries(holder.doc()?.groups ?? {}).filter(([, { objectIds }]) =>
    Array.isArray(objectIds) && objectIds.some((id) => gone.has(id as string)))
  if (groups.length > 0) changeNoted(holder, (doc) => {
    for (const [id] of groups) {
      const members = doc.groups![id].objectIds as string[]
      for (let index = members.length - 1; index >= 0; index -= 1) if (gone.has(members[index])) members.splice(index, 1)
    }
  })
  await deleteModelEntities(repo, rootUrl, 'connections', ids.filter((id) => !isObject(id)))
  await deleteModelEntities(repo, rootUrl, 'objects', ids.filter(isObject))
}
