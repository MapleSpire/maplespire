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
 * The elements that a base shard listed after the write head holds with
 * other values, and before a nightly fold those of every base shard
 * (`everyBase`): a tab that was offline while the head took its copy writes in
 * the base shard, which the fold then writes over. The head's copy is the one that is read (`rankModelShards`);
 * what a user typed in the other must not vanish with no message.
 *
 * Field by field: a value that only the other copy changed, after the head took
 * its own, joins the head. What the history or the dates leave in doubt is kept
 * and offered for review (`insertDuplicateOverrides`), the head's value shown.
 *
 * The other copy is neither changed nor removed: a tab still offline may write
 * in it, and its edit would be lost with the element it is in. So every pass
 * finds it again, and does nothing twice: a joined value is no longer
 * different, an offered one has its row, whatever was decided of it.
 *
 * The offers are committed BEFORE the head is written: a stop between the two
 * leaves only what the next pass does.
 */

import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import * as A from '@automerge/automerge'
import { changeEntity, entityLayers, type EntityPlace } from '../ai/core/entityUpdates.js'
import { findReadyDocument } from '../automergeRepoCompat.js'
import { withWriteLedger } from '../durableWrites.js'
import { type OverlayMetaLike, overlaySegmentUrls } from '../overlaySegments.js'
import { modelShardReadOrder, readMetaUrls } from '../modelMetaUrls.js'
import { DUPLICATE_JOURNAL, insertDuplicateOverrides, type OverrideInsert } from '../readModel/modelEpochOverrides.js'
import type { FencedTransaction } from '../readModel/modelEpochStore.js'
import { metaDocumentIdOf } from '../readModel/projectorService.js'
import { type Doc, duplicateElements, type ElementHistory, type ElementVersion, type Entity, fieldOrigins, possibleSources, type Kind, plain } from './duplicateShardCopies.js'

export interface RepairDeps extends EntityPlace {
  /** A transaction that only the holder of the workspace can commit. */
  fenced: FencedTransaction
  /** Asked in the same synchronous step as each change of a document. */
  mayWrite: () => boolean
  /** Given the id of every document this reads. */
  opened?: Set<string>
  /** Look at the base shards listed before every segment too. They are all
   * loaded: for a fold, which loads them anyway. */
  everyBase?: boolean
  /** Given, by url, the heads at which each shard was read. */
  readAt?: Map<string, A.Heads>
}

export interface RepairReport {
  /** Fields that joined the head. */
  merged: number
  /** Values newly offered for review. */
  offered: number
  /** Elements that changed during the analysis: the next pass takes them. */
  moved: number
  /** Documents with a part missing: their collection is left as it is. */
  unread: string[]
}

export type FieldDecision = 'keep' | 'join' | 'offer'

const lastWrite = ({ versions }: ElementHistory, field: string) => {
  let last = versions[0]!
  for (const version of versions) if (!isDeepStrictEqual(version.value[field], last.value[field])) last = version
  return last
}

/**
 * Every element edited since the last fold has an older copy in its base shard:
 * nearly always the one it was copied from, and nothing to say about it. So
 * there a field counts only if it was written after the element came, and not by
 * a fold (those from before this rule are told by their value, a segment's whole version).
 */
const isUsual = (listed: ElementHistory, theirs: ElementVersion, segmentVersions: ElementVersion[]): boolean =>
  theirs.folded || theirs === listed.versions[0] || segmentVersions.some(({ value }) => isDeepStrictEqual(value, theirs.value))

/** What becomes of each field of the older copy that differs from the head's.
 * `firstCopiedAt`: when a segment first took the element (`DuplicateElement.copiedAt`).
 * `early`: `DuplicateElement.segmentVersions`, for a base shard in its usual place. */
export function fieldDecisions(
  ranked: ElementHistory, listed: ElementHistory, firstCopiedAt = ranked.versions[0]!.time, early?: ElementVersion[],
): Record<string, FieldDecision> {
  const copiedAt = ranked.versions[0]!.time
  const sources = possibleSources(ranked, listed)
  return Object.fromEntries(Object.entries(fieldOrigins(ranked, listed, Boolean(early))).map(([field, origin]): [string, FieldDecision] => {
    const theirs = lastWrite(listed, field)
    const headWroteIt = !sources.some((value) => isDeepStrictEqual(value[field], ranked.versions[0]!.value[field]))
    const headCameAfter = theirs.time <= firstCopiedAt && !theirs.clockLate
    // Both began with this value, as in a copy of a version, and only the head changed it.
    if (theirs === listed.versions[0] && isDeepStrictEqual(theirs.value[field], ranked.versions[0]!.value[field])) return [field, 'keep']
    if (early && isUsual(listed, theirs, early)) return [field, 'keep']
    // Both wrote the field, and the history does not say whether the head's
    // writer saw the other value. It nearly always did: the later one stays (in
    // the same second, neither is).
    // Copied whole both, they have no history to say it: offered.
    const noHistory = ranked.whole && listed.whole && theirs === listed.versions[0]
    if (origin === 'unknown' && headWroteIt && headCameAfter && theirs.time !== firstCopiedAt && !noHistory) return [field, 'keep']
    // The head had this very value once it was typed, and was changed since.
    if (ranked.versions.some(({ value, time }) => time >= theirs.time && isDeepStrictEqual(value[field], theirs.value[field]))) return [field, 'keep']
    // An element never edited there has nothing of its own; an edited one, if
    // its date agrees that the head's copy came after.
    if (origin === 'ranked' && (listed.versions.length === 1 || headCameAfter)) return [field, 'keep']
    return [field, origin === 'listed' && theirs.time > Math.max(copiedAt, lastWrite(ranked, field).time) ? 'join' : 'offer']
  }))
}

async function open<T>(deps: RepairDeps, url: string) {
  const handle = await findReadyDocument<T>(deps.repo, url)
  deps.opened?.add(handle.documentId)
  return handle
}

/** Thrown to leave an element as it is. */
class Moved extends Error {}

/** How many times an element that keeps moving is looked at again. */
const PASSES = 3

/** The repair before a fold, which writes the head's copy over the other: throws
 * unless every value of the other is in the head, offered, or older than the
 * head's own write of the same field (`fieldDecisions`). A collection with
 * an `unread` document is not looked at: it must not be folded. */
export async function repairBeforeFold(deps: RepairDeps): Promise<RepairReport> {
  const total: RepairReport = { merged: 0, offered: 0, moved: 0, unread: [] }
  for (let pass = 0; pass < PASSES; pass += 1) {
    const report = await repairDuplicateShardCopies(deps)
    total.merged += report.merged
    total.offered += report.offered
    // After a join, once more: `readAt` then names the copies that are folded.
    if (report.moved === 0 && (report.merged === 0 || pass === PASSES - 1)) return { ...total, unread: report.unread }
  }
  throw new Error(`elements held twice were still changing after ${PASSES} passes`)
}

export async function repairDuplicateShardCopies(deps: RepairDeps): Promise<RepairReport> {
  const report: RepairReport = { merged: 0, offered: 0, moved: 0, unread: [] }
  const root = (await open<{ modelMetaUrl?: string }>(deps, deps.rootUrl)).doc()
  if (!root?.modelMetaUrl) return report
  const metaHandle = await open<Doc>(deps, root.modelMetaUrl)
  for (const kind of ['objects', 'connections'] as const) await repairCollection(deps, metaHandle.doc()!, kind, report)
  return report
}

async function repairCollection(deps: RepairDeps, meta: Doc, kind: Kind, report: RepairReport): Promise<void> {
  const listed = [...new Set(readMetaUrls(meta, kind === 'objects' ? 'objectShardUrls' : 'connectionShardUrls') ?? [])]
  // As the writer below reads them: with the segments that the list lacks.
  const ranked = entityLayers(meta as OverlayMetaLike, kind).urls.reverse()
  // The usual order: no shard is opened.
  if (!deps.everyBase && isDeepStrictEqual(listed, modelShardReadOrder(meta, kind))) return
  const segments = new Set(overlaySegmentUrls(meta as OverlayMetaLike, kind))
  const first = listed.findIndex((url) => segments.has(url))
  if (segments.size === 0) return
  const docs = new Map<string, Doc>()
  // The segments first: when they hold nothing, no base shard is opened.
  for (const url of [...ranked].reverse()) {
    if (!segments.has(url) && ![...docs.values()].some((doc) => Object.keys((doc[kind] ?? {}) as object).length > 0)) break
    // Under every segment by both rules.
    if (!deps.everyBase && !segments.has(url) && listed.indexOf(url) < first) continue
    const doc = (await open<Doc>(deps, url)).doc()!
    docs.set(url, doc)
    deps.readAt?.set(url, A.getHeads(doc))
  }
  const incomplete = [...docs].filter(([, doc]) => A.getMissingDeps(doc, []).length > 0).map(([url]) => url)
  if (incomplete.length > 0) {
    report.unread.push(...incomplete)
    return
  }
  const deleted = new Set((meta[kind === 'objects' ? 'deletedObjectIds' : 'deletedConnectionIds'] as string[] | undefined ?? []).map(String))
  const found = await duplicateElements(meta, kind, docs, ranked, deps.everyBase)
  report.moved += found.moved
  const elements = found.changing.filter(({ id }) => !deleted.has(id))

  const offers: OverrideInsert[] = []
  const joins: Array<{ id: string; shown: Entity; fields: Array<[string, unknown]> }> = []
  for (const { id, listed: url, rankedHistory, listedHistory, copiedAt, early, segmentVersions } of elements) {
    const [shown, other] = [rankedHistory.versions.at(-1)!.value, listedHistory.versions.at(-1)!.value]
    const joined: Array<[string, unknown]> = []
    for (const [field, decision] of Object.entries(fieldDecisions(rankedHistory, listedHistory, copiedAt, early ? segmentVersions : undefined)).sort(([a], [b]) => (a < b ? -1 : 1))) {
      if (decision === 'join') joined.push([field, other[field]])
      if (decision !== 'offer') continue
      const sourceDoc = metaDocumentIdOf(url)!
      const digest = createHash('sha256').update(JSON.stringify(other[field] ?? null)).digest('hex').slice(0, 16)
      offers.push({
        // The row's id holds the target: the ModelMeta changes with the epoch, and a decided value would come back.
        journalId: `${DUPLICATE_JOURNAL}${sourceDoc}:${digest}`, sourceDoc, targetDoc: sourceDoc,
        override: { target: [kind, id, field], late: other[field], current: shown[field], reason: 'leaf' },
        currentHeadsAtForward: [], lateActors: [lastWrite(listedHistory, field).actor],
      })
    }
    if (joined.length > 0) joins.push({ id, shown, fields: joined })
  }

  if (offers.length + joins.length === 0) return
  // Also with no offer: a server that another one replaced joins nothing either.
  report.offered += await deps.fenced((tx) => insertDuplicateOverrides(tx, deps.workspace, offers))
  await withWriteLedger(deps.repo, async (confirm) => {
    for (const { id, shown, fields } of joins) {
      try {
        await changeEntity(deps, kind, id, (current) => {
          if (!deps.mayWrite()) throw new Error('this server no longer holds the workspace: the repair of its duplicates stops')
          if (!current || !isDeepStrictEqual(plain(current), shown)) throw new Moved()
          const next = { ...current }
          for (const [field, value] of fields) if (value === undefined) delete next[field]; else next[field] = value
          return { next, written: () => { report.merged += fields.length } }
        })
      } catch (error) {
        if (!(error instanceof Moved)) throw error
        report.moved += 1
      }
    }
    await confirm()
  }, null)
}
