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
import { isValidAutomergeUrl, type AutomergeUrl, type DocHandle } from '@automerge/automerge-repo'
import { findReadyDocument, syncedHandle } from '../../automergeRepoCompat.js'
import type { FullModel } from '../../draft/materialize.js'
import { changeNoted } from '../../durableWrites.js'
import { rankModelShards, withMetaUrlView } from '../../modelMetaUrls.js'
import { createOverlayHead, overlaySegmentUrls, type OverlayMetaLike } from '../../overlaySegments.js'
import { changeStaticHead, recordStaticHeadBase } from '../../readModel/staticHeadWrite.js'
import type { Queryable } from '../../readModel/types.js'
import { assertNotChangedSince, fieldChanges, patchInPlace, replacedValues, type Plain, withChanges } from './fieldChanges.js'
import { clonePlain, type EntityColl, type InlineColl } from './modelOps.js'
import { AiToolError, type AiToolCtx } from './toolContext.js'

/**
 * An AI tool that updates an EXISTING element writes the fields it
 * changes, into the element as it is at that moment. The tools used to write
 * the whole element back as the AI had read it, which erased, with no message,
 * whatever a colleague had changed in between.
 *
 * - `apply` is run again on the live value, in the same synchronous step as the
 *   change: nothing can slip in between.
 * - A document that holds the element is changed in place, field by field. An
 *   overlay head that lacks it takes the live value plus the change, whole.
 * - A field that no longer has the value the AI knew is not overwritten: the
 *   call is refused, nothing is written, and the current value is given.
 * - An element deleted since is not brought back.
 *
 * The Git sync (`gitSync/modelWriter.ts`) writes through `changeEntity` too, with
 * its own rule about what it may replace.
 */

export type UpdatableColl = EntityColl | Exclude<InlineColl, 'tagSnapshots'>

/** Where an element is written. */
export type EntityPlace = Pick<AiToolCtx, 'repo' | 'rootUrl' | 'workspace'> & { db: Queryable }

interface RootLike { modelUrl?: string; modelMetaUrl?: string; registrySummaryOnly?: boolean }
type Doc = Record<string, unknown>

interface Live {
  /** Plain copy; undefined when absent or deleted. */
  current: Plain | undefined
  /** Where an update goes: the last layer. Undefined: a model with no overlay yet. */
  head: DocHandle<Doc> | undefined
  /** The head has its own copy. */
  held: boolean
  /** The document `current` was read from. */
  holder: DocHandle<Doc> | undefined
  meta: DocHandle<OverlayMetaLike> | undefined
  isStatic: boolean
}

const ATTEMPTS = 5
const BUSY = 'this element is being changed by somebody else right now — nothing was written; read it again and repeat the call'

const TOMBSTONES: Partial<Record<UpdatableColl, string>> = {
  objects: 'deletedObjectIds', connections: 'deletedConnectionIds', decisionRecords: 'deletedDecisionRecordIds',
}

/** The documents that may hold an element, the one that wins first: the overlay
 * segments, the current head before the others, then the base shards
 * (`rankModelShards`), with the segments that the shard list lacks. The head is
 * first even then, since it is where the change goes. `undefined` head: no
 * overlay segment yet. */
function layers(meta: DocHandle<OverlayMetaLike>, coll: UpdatableColl): { head: string | undefined; urls: string[] } {
  if (coll === 'groups' || coll === 'domains') return { head: meta.url, urls: [meta.url] }
  if (coll === 'objects' || coll === 'connections') return entityLayers(meta.doc() as OverlayMetaLike, coll)
  const view = withMetaUrlView(meta.doc() as OverlayMetaLike)
  return { head: meta.url, urls: [meta.url, ...[...(view.decisionRecordShardUrls as string[] | undefined ?? [])].reverse()] }
}

/** {@link layers} of the objects or the connections of one ModelMeta. */
export function entityLayers(meta: OverlayMetaLike, coll: EntityColl): { head: string | undefined; urls: string[] } {
  const view = withMetaUrlView(meta)
  const segments = overlaySegmentUrls(meta, coll)
  const listed = (coll === 'objects' ? view.objectShardUrls : view.connectionShardUrls) ?? []
  const unlisted = segments.filter((url) => !listed.includes(url))
  return { head: segments.at(-1), urls: rankModelShards([...unlisted, ...listed], segments, segments.at(-1)).reverse() }
}

function modelOf(root: DocHandle<RootLike>): { sharded: boolean; modelUrl: AutomergeUrl; isSummary: boolean } {
  const doc = root.doc()
  if (!doc) throw new Error('workspace root unavailable')
  const sharded = !!doc.modelMetaUrl && isValidAutomergeUrl(doc.modelMetaUrl)
  const modelUrl = sharded ? doc.modelMetaUrl : doc.modelUrl
  if (!modelUrl || !isValidAutomergeUrl(modelUrl)) throw new Error('workspace has no model document')
  return { sharded, modelUrl, isSummary: doc.registrySummaryOnly === true }
}

/**
 * Run `act` on the element as it is now. `act` is synchronous and is called
 * with no await since the last check that every document read is still the one
 * in use and that no layer was added: what it is given is current, and a
 * change it makes is made on exactly that.
 */
async function withLive<T>(ctx: EntityPlace, coll: UpdatableColl, id: string, act: (live: Live) => T): Promise<T> {
  const { repo } = ctx
  const inUse = (handle: DocHandle<unknown>) => syncedHandle(repo, handle.documentId) === handle
  const holds = (handle: DocHandle<Doc>) => (handle.doc()?.[coll] as Plain | undefined)?.[id] as Plain | undefined
  for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
    // Inside the loop: an epoch roll repoints the live root (`modelEpochRoll.ts`).
    const rootHandle = await findReadyDocument<RootLike>(repo, ctx.rootUrl)
    const { sharded, modelUrl, isSummary } = modelOf(rootHandle)
    const model = await findReadyDocument<Doc>(repo, modelUrl)
    const meta = sharded ? model as unknown as DocHandle<OverlayMetaLike> : undefined
    const plan = meta ? layers(meta, coll) : { head: model.url as string, urls: [model.url as string] }
    const read: Array<DocHandle<Doc>> = []
    for (const url of plan.urls) {
      const handle = url === model.url ? model : await findReadyDocument<Doc>(repo, url)
      read.push(handle)
      if (holds(handle)) break
    }
    // No await from here to the end of `act`.
    if (![rootHandle, model, ...read].every(inUse) || modelOf(rootHandle).modelUrl !== modelUrl) continue
    if (meta && !isDeepStrictEqual(layers(meta, coll), plan)) continue
    const holder = read.find((handle) => holds(handle))
    // Its last holder lost it while the others were read: look below it again.
    if (!holder && read.length < plan.urls.length) continue
    const tombstones = TOMBSTONES[coll] && meta ? meta.doc()?.[TOMBSTONES[coll]] as string[] | undefined : undefined
    const deleted = !holder || tombstones?.includes(id)
    const head = plan.head ? read[0] : undefined
    return act({
      current: deleted ? undefined : clonePlain(holds(holder)!),
      head,
      held: !!head && holder === head,
      holder,
      meta,
      isStatic: isSummary && (coll === 'objects' || coll === 'connections'),
    })
  }
  throw new AiToolError(BUSY, 409)
}

export interface EntityUpdate<T> {
  /** The element as written. */
  entity: T
  /** See {@link replacedValues}. */
  replaced: Plain | undefined
}

/**
 * Change one existing element. `decide` is given a plain copy of the element as
 * it is, undefined when absent or deleted, and answers what it becomes; what it
 * throws refuses the change with nothing written. It must be pure: it is called
 * again when the element moved during a wait, and the answer that is written is
 * the one it gave in the same synchronous step. `written` runs in that step too.
 */
export async function changeEntity(
  ctx: EntityPlace, coll: UpdatableColl, id: string, decide: (current: Plain | undefined) => { next: Plain; written?: () => void },
): Promise<void> {
  let recorded: { headUrl: string; base: Plain } | undefined
  let created: string | undefined
  for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
    const outcome = await withLive(ctx, coll, id, (live) => {
      const { current, head, meta } = live
      const { next, written } = decide(current && clonePlain(current))
      if (!current) throw new Error(`${coll} "${id}" does not exist`) // a creation is `createModelEntities`
      // Nothing to change: no copy goes in the head. A copy says that something
      // changed (`possibleSources`). The holder is noted: it may not be stored yet.
      if (!live.held && !live.isStatic && isDeepStrictEqual(current, next)) {
        changeNoted(live.holder!, () => {})
        written?.()
        return { kind: 'written' as const }
      }
      if (!head) return { kind: 'no-head' as const, meta: meta! }
      if (!live.held && live.isStatic && head.url !== created
        && !(recorded?.headUrl === head.url && isDeepStrictEqual(recorded.base, current))) {
        return { kind: 'needs-base' as const, headUrl: head.url as string, base: current }
      }
      // An unchanged element is noted too: it may not be stored yet.
      const write = (doc: Doc) => {
        if (live.held) return patchInPlace((doc[coll] as Record<string, Plain>)[id]!, current, next)
        // Assign, then RE-READ: the assignment's value is the plain `{}`.
        if (!doc[coll]) doc[coll] = {}
        ;(doc[coll] as Plain)[id] = next
      }
      if (live.isStatic) changeStaticHead(head, write)
      else changeNoted(head, write)
      written?.()
      return { kind: 'written' as const }
    })
    if (outcome.kind === 'written') return
    const segments = coll as EntityColl // only their model has overlay heads
    if (outcome.kind === 'no-head') {
      created = (await createOverlayHead(ctx.repo, outcome.meta, segments, { workspace: ctx.workspace, rootUrl: ctx.rootUrl })).url
      continue
    }
    await recordStaticHeadBase(ctx.db, ctx.workspace, segments, outcome.headUrl, { [id]: outcome.base })
    recorded = outcome
  }
  throw new AiToolError(BUSY, 409)
}

/**
 * Update one existing element for an AI tool. `read`: the model the tool read, the measure of
 * "changed since" when the session shows nothing older. `apply`: pure, called
 * on a plain copy, possibly several times; what it throws refuses the update
 * with nothing written.
 */
export async function updateEntity<T extends object>(
  ctx: AiToolCtx, read: FullModel, coll: UpdatableColl, id: string, apply: (current: T) => T,
): Promise<EntityUpdate<T>> {
  let result: EntityUpdate<T> | undefined
  await changeEntity(ctx, coll, id, (current) => {
    if (!current) {
      throw new AiToolError(`"${id}" was deleted since you read it — nothing was written, and it is not brought back`, 409)
    }
    const next = clonePlain(apply(clonePlain(current) as T)) as Plain
    const changes = fieldChanges(current, next)
    assertNotChangedSince(ctx, coll, id, read[coll][id], current, changes)
    return {
      next,
      written: () => {
        ctx.session.learnWritten(coll, id, withChanges(changes))
        result = { entity: next as T, replaced: replacedValues(changes) }
      },
    }
  })
  return result!
}
