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
 * The elements that two shards of one model hold with different values,
 * and among them those that read otherwise once the rank rules and no longer
 * the list order (`rankModelShards`). To run from the NEW image on the database
 * of the OLD one, before an upgrade: PostgreSQL itself refuses it any write.
 *
 * It answers for the moment it runs: a server or a tab still open can add some.
 */

import { isDeepStrictEqual } from 'node:util'
import { setImmediate as nextTurn } from 'node:timers/promises'
import * as A from '@automerge/automerge'
import type { Pool, PoolClient } from 'pg'
import { OVERLAY_COMPACTION_FOLD_MESSAGE } from '../readModel/compaction.js'
import { modelShardReadOrder, readMetaUrl, readMetaUrls } from '../modelMetaUrls.js'
import { readStoredRows } from '../readModel/storedDocumentSurvey.js'
import { metaDocumentIdOf } from '../readModel/projectorService.js'
import { enumerateMaintainableWorkspaces } from './maintainableWorkspaces.js'

export type Doc = A.Doc<Record<string, unknown>>
export type Kind = 'objects' | 'connections'
export type Entity = Record<string, unknown>

/** Who changed a field since the write head took its copy: `ranked`, only the
 * copy that the rank reads; `listed`, only the one that the list order reads;
 * `both`; `unknown`, the history does not say. */
export type FieldOrigin = 'ranked' | 'listed' | 'both' | 'unknown'

export interface DivergentElement {
  kind: Kind
  id: string
  /** The url of the shard whose copy the list order reads, and the rank. */
  listed: string
  ranked: string
  fields: Record<string, FieldOrigin>
}

export interface WorkspaceCopies {
  workspace: string
  /** The shards in list order: `base`, `overlay` or `head`. */
  order: Record<Kind, string[]>
  /** Elements that at least two shards hold with different values, counted in the
   * collections whose list is out of rank order: elsewhere the upgrade changes nothing. */
  different: number
  /** Those of them that read otherwise by the rank than by the list. */
  changing: DivergentElement[]
  /** Documents that could not be read: this workspace is not proven. */
  unread: string[]
}

export const plain = (value: unknown): unknown => JSON.parse(JSON.stringify(value ?? null, (_, v: unknown) => (typeof v === 'bigint' ? String(v) : v)))
const entityIn = (doc: Doc | undefined, kind: Kind, id: string): Entity | undefined => {
  const held = (doc?.[kind] as Record<string, Entity> | undefined)?.[id]
  return held === undefined ? undefined : plain(held) as Entity
}

export interface ElementVersion {
  value: Entity
  /** The clock of the machine that wrote it, in seconds, and its actor. */
  time: number
  actor: string
  /** The nightly fold wrote it, from a segment's copy. */
  folded: boolean
  /** It is dated before a change of the element it builds on: the clock of that machine is late. */
  clockLate: boolean
}

export interface ElementHistory {
  /** Oldest first, each once, since the element last came into the shard. */
  versions: ElementVersion[]
  /** It came with the document's first content: a copy of a version, an epoch
   * or an import wrote it there whole, and what came before is not in it. */
  whole: boolean
}

/** By how many seconds two machines on time may differ. */
const CLOCK_TOLERANCE_S = 60

/** How long the replay of a history may keep the thread, in milliseconds. */
const TURN_MS = 10

export async function elementHistories(doc: Doc, kind: Kind, ids: ReadonlySet<string>): Promise<Map<string, ElementHistory>> {
  const histories = new Map<string, ElementHistory>([...ids].map((id) => [id, { versions: [], whole: false }]))
  const collection = A.getObjectId(doc, kind)
  // Which element an object belongs to, made objects included: `counter@actor`.
  const elementOf = new Map<string, string>()
  let replayed = A.init<Record<string, unknown>>()
  let pending: Uint8Array[] = []
  let first = true
  // By change: the latest date in its history, itself included.
  const latest = new Map<string, number>()
  let turn = performance.now()
  try {
    for (const raw of A.getAllChanges(doc)) {
      if (performance.now() - turn > TURN_MS) {
        await nextTurn()
        turn = performance.now()
      }
      const change = A.decodeChange(raw)
      const seen = change.deps.reduce((max, hash) => Math.max(max, latest.get(hash) ?? -Infinity), -Infinity)
      latest.set(change.hash, Math.max(seen, change.time))
      const touched = new Set<string>()
      change.ops.forEach((op, index) => {
        const id = op.obj === collection ? String(op.key) : elementOf.get(op.obj)
        if (id === undefined || !ids.has(id)) return
        touched.add(id)
        if (op.action.startsWith('make')) elementOf.set(`${change.startOp + index}@${change.actor}`, id)
      })
      pending.push(raw)
      const whole = first
      if (change.ops.length > 0) first = false
      if (touched.size === 0) continue
      ;[replayed] = A.applyChanges(replayed, pending)
      pending = []
      for (const id of touched) {
        const now = entityIn(replayed, kind, id)
        const { versions } = histories.get(id)!
        // Both: another element's fast clock says nothing, nor does a concurrent change.
        const before = Math.min(seen, versions.reduce((max, { time }) => Math.max(max, time), -Infinity))
        const version = now && { value: now, time: change.time, actor: change.actor, folded: change.message === OVERLAY_COMPACTION_FOLD_MESSAGE, clockLate: change.time + CLOCK_TOLERANCE_S < before }
        if (!version) histories.set(id, { versions: [], whole: false })
        else if (versions.length === 0) histories.set(id, { versions: [version], whole })
        else if (!isDeepStrictEqual(now, versions.at(-1)!.value)) versions.push(version)
      }
    }
  } finally {
    A.free(replayed)
  }
  return histories
}

const differing = (a: Entity, b: Entity): string[] =>
  [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((field) => !isDeepStrictEqual(a[field], b[field]))

/**
 * The versions of the listed copy that the ranked one can have been copied from:
 * the closest to its first version. A writer copies an element only to change it
 * (`changeEntity`). So a first version equal to an old one, not to the one of
 * that moment, puts a value back: it was copied from another.
 */
export function possibleSources(ranked: ElementHistory, listed: ElementHistory): Entity[] {
  const first = ranked.versions[0]!
  const measured = listed.versions.map(({ value, time }) => ({ value, time, distance: differing(first.value, value).length }))
  const before = measured.filter(({ time }) => time <= first.time)
  const putBack = !ranked.whole && measured.some(({ distance }) => distance === 0) && (before.at(-1)?.distance ?? 0) > 0
  const candidates = putBack ? before.filter(({ distance }) => distance > 0) : measured
  const nearest = Math.min(...candidates.map(({ distance }) => distance))
  return candidates.filter(({ distance }) => distance === nearest).map(({ value }) => value)
}

/**
 * Who changed each field on which two copies differ. A field on which the
 * {@link possibleSources} differ has no known origin, and none has when either
 * document was written whole.
 *
 * An indication for the person who decides, not a proof: a writer that put a
 * field back and changed another reads as if it had copied an earlier version.
 * `evenWhole`: for a field written after the documents were, whose history is there.
 */
export function fieldOrigins(ranked: ElementHistory, listed: ElementHistory, evenWhole = false): Record<string, FieldOrigin> {
  const [now, then] = [ranked.versions.at(-1)!.value, listed.versions.at(-1)!.value]
  const bases = possibleSources(ranked, listed)
  const origin = (field: string): FieldOrigin => {
    const base = bases[0]![field]
    if ((!evenWhole && (ranked.whole || listed.whole)) || bases.some((other) => !isDeepStrictEqual(other[field], base))) return 'unknown'
    const [byRanked, byListed] = [!isDeepStrictEqual(now[field], base), !isDeepStrictEqual(then[field], base)]
    return byRanked && byListed ? 'both' : byRanked ? 'ranked' : 'listed'
  }
  return Object.fromEntries(differing(now, then).map((field) => [field, origin(field)]))
}

export interface DuplicateElement extends Omit<DivergentElement, 'fields'> {
  /** False: both rules read the ranked copy, a newer segment being listed after
   * the other one, which a fold still writes over. */
  readsOtherwise: boolean
  /** The other copy is in a base shard listed before every segment, where the
   * segments are put over it by both rules (only with `everyBase`). */
  early: boolean
  rankedHistory: ElementHistory
  listedHistory: ElementHistory
  /** When the first of the overlay segments that still hold it took its copy: the
   * ranked one may have been copied from another segment, long after. */
  copiedAt: number
  /** Every version that a segment which still holds it gave it. */
  segmentVersions: ElementVersion[]
}

const FIELDS = {
  objects: ['objectShardUrls', 'editsObjectShardUrls', 'editsObjectShardUrl'],
  connections: ['connectionShardUrls', 'editsConnectionShardUrls', 'editsConnectionShardUrl'],
} as const

/**
 * One collection of one model. `docs` by url, those that could be read;
 * `ranked`, the shards, the one that wins last. Next to the ranked copy: the
 * one the list order reads, and the one of the last base shard listed after an
 * overlay segment, which users may have been shown before a newer segment took
 * the element. With `everyBase`, the one of a base shard listed before every
 * segment as well. `moved`: elements that left a shard meanwhile.
 */
export async function duplicateElements(
  meta: unknown, kind: Kind, docs: ReadonlyMap<string, Doc>, ranked: readonly string[] = modelShardReadOrder(meta, kind), everyBase = false,
): Promise<{ different: number; changing: DuplicateElement[]; moved: number }> {
  const listed = [...new Set(readMetaUrls(meta, FIELDS[kind][0]) ?? [])]
  const overlays = new Set([...(readMetaUrls(meta, FIELDS[kind][1]) ?? []), readMetaUrl(meta, FIELDS[kind][2])])
  const firstOverlay = listed.findIndex((url) => overlays.has(url))
  const lateBases = listed.filter((url, index) => firstOverlay >= 0 && index > firstOverlay && !overlays.has(url))
  const earlyBases = everyBase ? listed.slice(0, Math.max(0, firstOverlay)) : []
  const holders = new Map<string, string[]>()
  for (const url of ranked) for (const id of Object.keys((docs.get(url)?.[kind] ?? {}) as object)) holders.set(id, [...(holders.get(id) ?? []), url])
  let different = 0
  const changing: Array<Omit<DuplicateElement, 'rankedHistory' | 'listedHistory' | 'copiedAt' | 'segmentVersions'> & { segments: string[] }> = []
  for (const [id, urls] of holders) {
    if (urls.length < 2) continue
    const copies = new Map(urls.map((url) => [url, entityIn(docs.get(url), kind, id)!]))
    if ([...copies.values()].every((copy) => isDeepStrictEqual(copy, copies.get(urls[0]!)))) continue
    different += 1
    const [byRank, byList] = [urls.at(-1)!, listed.filter((url) => copies.has(url)).at(-1)]
    const lateBase = lateBases.filter((url) => copies.has(url)).at(-1)
    const earlyBase = overlays.has(byRank) ? earlyBases.filter((url) => copies.has(url)).at(-1) : undefined
    for (const other of new Set([byList, lateBase, earlyBase])) {
      if (other === undefined || isDeepStrictEqual(copies.get(byRank), copies.get(other))) continue
      changing.push({ kind, id, listed: other, ranked: byRank, readsOtherwise: other === byList, early: other === earlyBase, segments: urls.filter((url) => url === byRank || overlays.has(url)) })
    }
  }
  // Each document's history is walked once, for all of its elements.
  const wanted = new Map<string, Set<string>>()
  for (const { id, listed: other, segments } of changing) for (const url of [other, ...segments]) wanted.set(url, (wanted.get(url) ?? new Set()).add(id))
  const histories = new Map<string, Map<string, ElementHistory>>()
  for (const [url, ids] of wanted) histories.set(url, await elementHistories(docs.get(url)!, kind, ids))
  // A document's history can be newer than the copy compared above.
  const still = changing.filter(({ id, listed: other, segments }) => [other, ...segments].every((url) => histories.get(url)!.get(id)!.versions.length > 0))
  return {
    different,
    moved: changing.length - still.length,
    changing: still.map(({ segments, ...element }) => ({
      ...element,
      rankedHistory: histories.get(element.ranked)!.get(element.id)!,
      listedHistory: histories.get(element.listed)!.get(element.id)!,
      copiedAt: Math.min(...segments.map((url) => histories.get(url)!.get(element.id)!.versions[0]!.time)),
      segmentVersions: segments.flatMap((url) => histories.get(url)!.get(element.id)!.versions),
    })),
  }
}

export async function divergentCopies(
  meta: unknown, kind: Kind, docs: ReadonlyMap<string, Doc>,
): Promise<{ different: number; changing: DivergentElement[] }> {
  const { different, changing } = await duplicateElements(meta, kind, docs)
  return {
    different,
    changing: changing.filter(({ readsOtherwise }) => readsOtherwise).map(({ rankedHistory, listedHistory, readsOtherwise: _, copiedAt: __, early: ___, segmentVersions: ____, ...element }) => ({ ...element, fields: fieldOrigins(rankedHistory, listedHistory) })),
  }
}

export async function censusDuplicateShardCopies(db: Pool): Promise<WorkspaceCopies[]> {
  const client = await db.connect()
  let broken: Error | undefined
  try {
    // One snapshot for the lists and the rows, and no write possible.
    await client.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY')
    const result: WorkspaceCopies[] = []
    for (const { landscapeId, versionId, rootUrl } of await enumerateMaintainableWorkspaces(client)) {
      result.push(await censusOne(client, `${landscapeId}/${versionId}`, rootUrl))
    }
    await client.query('COMMIT')
    return result
  } catch (error) {
    await client.query('ROLLBACK').catch((rollback: Error) => { broken = rollback })
    throw error
  } finally {
    client.release(broken)
  }
}

async function censusOne(client: PoolClient, workspace: string, rootUrl: string): Promise<WorkspaceCopies> {
  const unread: string[] = []
  const opened: Doc[] = []
  const load = async (pointer: unknown): Promise<Doc | undefined> => {
    const id = metaDocumentIdOf(pointer)
    const url = id ?? 'a pointer that names no document'
    const rows = id ? await readStoredRows(client, id) : []
    if (rows.length === 0) { unread.push(url); return undefined }
    try {
      // `load`, which refuses damaged bytes: `loadIncremental` stops at them
      // without a word, and the elements behind them would not be counted.
      const doc = A.load<Record<string, unknown>>(Buffer.concat(rows.map(({ data }) => data)))
      opened.push(doc)
      if (A.getMissingDeps(doc, []).length === 0) return doc
      unread.push(url)
      return undefined
    } catch { unread.push(url); return undefined }
  }
  const root = await load(rootUrl)
  // No ModelMeta: the model is one document, nothing to rank.
  const meta = root?.modelMetaUrl ? await load(root.modelMetaUrl) : undefined
  const found: WorkspaceCopies = { workspace, order: { objects: [], connections: [] }, different: 0, changing: [], unread }
  for (const kind of ['objects', 'connections'] as const) {
    const [list, segments, head] = FIELDS[kind]
    const listed = readMetaUrls(meta, list) ?? []
    const overlays = readMetaUrls(meta, segments) ?? []
    const top = readMetaUrl(meta, head) ?? overlays.at(-1)
    found.order[kind] = listed.map((url) => (url === top ? 'head' : overlays.includes(url) ? 'overlay' : 'base'))
    // In the usual order nothing reads otherwise: the shards are not even opened.
    if (isDeepStrictEqual([...new Set(listed)], modelShardReadOrder(meta, kind))) continue
    const docs = new Map<string, Doc>()
    for (const url of new Set(listed)) { const doc = await load(url); if (doc) docs.set(url, doc) }
    const { different, changing } = await divergentCopies(meta, kind, docs)
    found.different += different
    found.changing.push(...changing)
  }
  for (const doc of opened) A.free(doc)
  return found
}

/** 0: nothing reads otherwise. 1: some elements do. 2: not proven. */
export function censusExitCode(result: readonly WorkspaceCopies[]): number {
  return result.some(({ unread }) => unread.length > 0) ? 2 : result.some(({ changing }) => changing.length > 0) ? 1 : 0
}

export function describeCensus(result: readonly WorkspaceCopies[]): string[] {
  const lines = result.flatMap(({ workspace, order, different, changing, unread }) => {
    if (different === 0 && unread.length === 0) return []
    const runs = (kind: Kind) => order[kind].reduce<Array<[string, number]>>((all, role) => {
      if (all.at(-1)?.[0] === role) all.at(-1)![1] += 1
      else all.push([role, 1])
      return all
    }, []).map(([role, count]) => (count > 1 ? `${count} ${role}` : role)).join(', ')
    return [
      `${workspace}: ${different} element(s) held twice with different values, ${changing.length} that read otherwise after the upgrade`,
      `  objects in: ${runs('objects')}; connections in: ${runs('connections')}`,
      ...changing.map(({ kind, id, fields }) => `  ${kind}/${id}: ${Object.entries(fields).map(([field, origin]) => `${field} (${origin})`).join(', ')}`),
      ...unread.map((url) => `  NOT READ: ${url}`),
    ]
  })
  const total = result.reduce((sum, { changing }) => sum + changing.length, 0)
  return [...lines, `${result.length} workspace(s), ${total} element(s) that read otherwise after the upgrade`]
}
