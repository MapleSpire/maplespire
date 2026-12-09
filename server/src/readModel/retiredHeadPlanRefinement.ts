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

import { getBackend } from '@automerge/automerge'
import {
  collectAutomergeEntityConflicts,
  mergeConcurrentAutomergeEntity,
  wholeEntityConflictIds,
  type OverlayCollection,
} from './overlayHistoryProtocol.js'
import { overlayEntityBases } from './overlayHistoryStore.js'
import {
  forwardsLateWrites,
  hasAllHeads,
  loadOrdinaryHeadRetirements,
  retirementKey,
  type OrdinaryHeadRetirement,
  type RetiredHeadForwardPlan,
} from './ordinaryHeadForwarding.js'
import type { WorkspaceKey } from './projector.js'
import type { Queryable } from './types.js'

type Entity = Record<string, unknown>

const isEntity = (value: unknown): value is Entity => (
  Boolean(value) && typeof value === 'object' && !Array.isArray(value)
)

const plain = <T>(value: unknown): T => JSON.parse(JSON.stringify(value ?? {})) as T

const entityField = (collection: OverlayCollection) => collection === 'object' ? 'objects' : 'connections'

/** The listed segments of the collection, as the plane reads them, taken ONCE
 * per refinement (after the retired head's own captured bases are read). */
export interface RetiredHeadPlanChain {
  /** Document ids, the plane's read order (later wins). */
  ordered: readonly string[]
  /** What the listed segment `documentId` serves for `ids`, as plain copies;
   * an id it does not hold (as an entity) is absent. `atHeads` is given for a
   * head with a forwarding row (`retired` or `folded`, with H_r): its value AT
   * those heads — what it served when it was retired, not what late writes
   * forwarded since have made of it. */
  values(documentId: string, ids: readonly string[], atHeads: readonly string[] | null): Promise<Map<string, Entity>>
  /** When true, an OLDER head with a forwarding row that lends an id's base
   * at its H_r is also read LIVE (`values(…, null)`); an id it no longer
   * holds was deleted since (the client removes a deleted entity's key from
   * every overlay segment), and the plan entry is marked `overridesServed`.
   * Needed where a segment that keeps a deleted entity is LISTED (the
   * ordinary plane's base shards): absent (the static plane), unchanged. */
  detectsDeletion?: boolean
  /** For a retired head ModelMeta no longer lists (a fold unlisted it):
   * `anchor`, the index in `ordered` that stands in its place — the segments
   * before it are older, those after it later, and the one AT it (a fold
   * product, which may hold LATER heads' values) is neither — or `null` when
   * no listed segment stands in its place (then only the later step runs,
   * over every listed segment); and `older`, the UNLISTED heads folded
   * together with it that preceded it (oldest first), which `values` must
   * answer for too — read after nothing listed is newer than them, before the
   * listed segments older than the anchor (
   * skipping them took an older base and undid a revert). Absent: such a head
   * uses its own captured base only. */
  unlistedAnchor?(
    retiredDocumentId: string,
    rows: ReadonlyMap<string, OrdinaryHeadRetirement>,
  ): Promise<{ anchor: number | null; older: string[] }>
}

/** The entity values of `ids` in `doc` AT `heads`, read from the backend for
 * those ids only, never through a whole-document `view` (~10 ms on the Mac
 * for a head at the rotation threshold, growing with its size: QA lens,
 * round 2, measured; the large-workspace read-model work plan was sliced for that very reason).
 * Exactly the map entities `view(doc, heads)` serves at those ids. When the
 * history lacks one of `heads`, the LIVE values (a head the row names
 * unknown heads of: the forward refuses it anyway, `unknown-heads`). Both
 * planes' chain readers use this. */
export function entityValuesAtHeads(
  doc: unknown,
  collection: OverlayCollection,
  heads: readonly string[],
  ids: readonly string[],
): Map<string, Entity> {
  const field = entityField(collection)
  if (!doc) return new Map()
  if (!hasAllHeads(doc, heads)) return entityValuesOf((doc as Record<string, Record<string, unknown> | undefined>)[field], ids)
  return mapValuesAt(getBackend(doc as never), field, [...heads], ids)
}

/** For each of `ids` holding a MAP at `heads` in the entity map `field`, its
 * materialised value (the JSON winner there, as `view` serves it). */
function mapValuesAt(
  backend: ReturnType<typeof getBackend>,
  field: string,
  heads: string[],
  ids: readonly string[],
): Map<string, Entity> {
  const out = new Map<string, Entity>()
  const map = backend.getWithType('_root', field, heads)
  if (!map || map[0] !== 'map') return out
  for (const id of ids) {
    const value = backend.getWithType(map[1] as string, id, heads)
    if (value && value[0] === 'map') out.set(id, plain(backend.materialize(value[1] as string, heads)))
  }
  return out
}

/** Plain copies of the ids of `entities` that hold an entity. */
export function entityValuesOf(entities: Record<string, unknown> | undefined, ids: readonly string[]): Map<string, Entity> {
  const out = new Map<string, Entity>()
  for (const id of ids) {
    const value = entities?.[id]
    if (isEntity(value)) out.set(id, plain(value))
  }
  return out
}

export interface RefineRetiredHeadPlanArgs {
  db: Queryable
  key: WorkspaceKey
  collection: OverlayCollection
  retiredDocumentId: string
  /** The plan `forwardRetiredHead` made, adjusted IN PLACE. */
  plan: RetiredHeadForwardPlan
  /** The retired document value it was planned from. Read only: nothing here
   * ever writes into the retired head. */
  retiredDoc: unknown
  tombstones: ReadonlySet<string>
  /** Asked once, and only when a candidate needs a chain base the retired
   * head's own captured base does not give. */
  chain: () => RetiredHeadPlanChain
}

/**
 * the rotated-workspace promotion (review rounds 2 and 3), shared with the ordinary plane by the large-workspace read-model work:
 * what the plan of a retired head's forward reads as the JSON winner is not
 * enough in two shapes, both from the first write of an entity into a fresh
 * head being a WHOLE-entity put (`ordinaryHeadRotator.ts` limit (a)):
 *
 *  - a `$` CONFLICT: the late put and another client's put of the same key
 *    (two first writes into the same fresh head). JSON shows the winner,
 *    decided by actor order; when the late writer's branch loses, the plan
 *    finds the entity unchanged and carries nothing (e2e run 2,
 *    an internal measurement record; on the ordinary plane,
 *    `ordinaryHeadForwardRefinement.integration.test.ts` (a)). The entity is
 *    forwarded as the UNION of its branches, computed IN MEMORY — never
 *    written back into the retired head, which offline clients still hold: a
 *    replaced map would orphan every field they write into the old one later
 *    (correctness lens, round 2, measured). BOTH ends are unions: the
 *    historical value at the plan's `to`, and the forward's base at its
 *    `from` — the `$` stays in the retired head for ever, and a base taken as
 *    the winner would re-apply the losing branch's fields at every later
 *    touch of the entity, undoing a revert made since in the current head
 *    (round 3, measured). A same-field tie inside a union keeps Automerge's
 *    winner;
 *  - an entity ABSENT at the forwarding point: the plan has no base, the
 *    merge takes `{}`, and every field of the put that differs from what the
 *    current head serves reads as a conflict the current head wins — the
 *    late field masked by a later head's whole entity. Its base is made what
 *    the chain served before the put, as far as the server can know it
 *    ({@link chainEntityBases}).
 *
 * Nothing found for an id: that id's entry is left as planned.
 */
export async function refineRetiredHeadPlan(args: RefineRetiredHeadPlanArgs): Promise<void> {
  const { plan, retiredDoc } = args
  const field = entityField(args.collection)
  const entitiesAt = (doc: unknown) => ((doc as Record<string, unknown> | undefined)?.[field] ?? {}) as Record<string, unknown>
  const entities = entitiesAt(retiredDoc)
  // Only the ids the plan touched can become candidates: the walk is not
  // paid for every entity of the retired head on every forward.
  const conflicts = collectAutomergeEntityConflicts(entities, [...plan.entities.keys(), ...plan.ignored])
  const whole = new Set(wholeEntityConflictIds(conflicts))
  const candidates: string[] = []
  for (const [id, entry] of plan.entities) if (entry.base === undefined || whole.has(id)) candidates.push(id)
  // Ignored because the WINNER did not move: a losing `$` branch is still
  // owed.
  for (const id of plan.ignored) {
    if (whole.has(id) && !args.tombstones.has(id) && isEntity(entities[id])) candidates.push(id)
  }
  if (!candidates.length) return
  const removed = new Set<string>()
  const chain = await chainEntityBases(args, candidates, removed)
  // The retired head at the forwarding point, for the unions at `from`.
  // The `$` branches there are read from the backend AT those heads:
  // `getConflicts` on a `view` answers for the live document, not the view
  // (measured: it reported the late put's branch at a `from` before it).
  const backend = getBackend(retiredDoc as never)
  const atFrom = mapValuesAt(backend, field, plan.fromHeads, candidates)
  const mapAtFrom = backend.getWithType('_root', field, plan.fromHeads)
  const branchesAtFrom = (id: string): Entity[] => {
    if (!mapAtFrom || mapAtFrom[0] !== 'map') return []
    return backend.getAll(mapAtFrom[1] as string, id, plan.fromHeads)
      .filter((value) => value[0] === 'map')
      .map((value) => backend.materialize(value[1] as string, plan.fromHeads) as Entity)
  }
  const union = (id: string, winner: Entity, entityConflicts: Record<string, unknown[]>): Entity => {
    const merged = mergeConcurrentAutomergeEntity<Entity>(chain.get(id) ?? winner, winner, winner, entityConflicts)
    return isEntity(merged.value) ? merged.value : winner
  }
  const sameJson = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right)
  for (const id of candidates) {
    const winner = plain<Entity>(entities[id])
    const entry = plan.entities.get(id) ?? { base: undefined, historical: winner }
    const fromWinner = atFrom.get(id)
    // The retired head's OWN value at `from` (the union when it held a `$`
    // there): what it served before this forward's changes, which is what
    // it contributes to `servedElsewhere`.
    let own = fromWinner
    const fromBranches = fromWinner ? branchesAtFrom(id) : []
    if (fromWinner && fromBranches.length > 1) own = union(id, fromWinner, { $: fromBranches })
    const base = own ?? chain.get(id)
    const historical = whole.has(id) ? union(id, winner, conflicts.get(id) ?? {}) : entry.historical
    // Ignored only when the retired head's OWN value at `from` already is
    // `historical` (nothing new since the last forward). A CHAIN base equal
    // to it proves nothing: after a deletion the chain no longer serves it,
    // and a late re-create identical to it was dropped (review round 3,
    // executed); the apply skips a creation already served as is.
    if (own !== undefined && sameJson(own, historical)) {
      // Nothing the forward has not already carried.
      if (plan.entities.delete(id)) plan.ignored.push(id)
      continue
    }
    const ignoredAt = plan.ignored.indexOf(id)
    if (ignoredAt >= 0) plan.ignored.splice(ignoredAt, 1)
    // Absent from the retired head at `from`, its base lent by an older head
    // that has lost the key since: a re-create after a deletion (review
    // round 4) — what other segments still serve is stale.
    const overridesServed = own === undefined && removed.has(id)
    plan.entities.set(id, { base, historical, atFrom: own, ...(overridesServed ? { overridesServed } : {}) })
  }
}

/**
 * See {@link refineRetiredHeadPlan}: for each of `ids`, the value the chain
 * served before the retired head's late put, or nothing. In this order:
 *
 *  1. the base captured for the retired head itself when it was current (the
 *     served row before its first publish of the entity — both projectors
 *     capture one for every id they publish from a current head);
 *  2. else the value of the latest OLDER listed segment holding the entity —
 *     read at its own H_r when it is itself a head with a forwarding row, so
 *     another late writer's edit carried since is not taken as this one's
 *     view (round 3, measured);
 *  3. else the base captured for the first LATER segment that has one (what
 *     was served before that head first wrote it — a late writer's view
 *     predates it).
 *
 * A retired head no longer listed (a fold unlisted it) is placed where the
 * chain's `unlistedAnchor` says (a `folded` head still
 * forwards, and without a place in the chain its late first put merged
 * against `{}`), the heads folded before it into the same product read as
 * its nearest older segments; a chain without one uses the head's own
 * captured base only.
 * Two statements on the captured bases (the retired head's, then every later
 * segment's at once), one on the retirement rows.
 */
export async function chainEntityBases(
  args: Pick<RefineRetiredHeadPlanArgs, 'db' | 'key' | 'collection' | 'retiredDocumentId' | 'chain'>,
  ids: readonly string[],
  /** Filled with the ids whose base an older head lent at its H_r but no
   * longer holds live (deleted since), when the chain `detectsDeletion`. */
  removed?: Set<string>,
): Promise<Map<string, Entity>> {
  const { db, key, collection: kind, retiredDocumentId } = args
  const found = new Map<string, Entity>()
  const remaining = () => ids.filter((id) => !found.has(id))
  for (const [id, base] of await overlayEntityBases(db, key, kind, retiredDocumentId, ids)) {
    if (base.existed && base.data) found.set(id, plain(base.data))
  }
  if (!remaining().length) return found
  const chain = args.chain()
  const ordered = chain.ordered
  const listedAt = ordered.indexOf(retiredDocumentId)
  if (listedAt < 0 && !chain.unlistedAnchor) return found
  const rows = await loadOrdinaryHeadRetirements(db, key)
  // [olderEnd, laterStart): the place of the retired head, or of what stands
  // in for it; null anchor: nothing older is known, every segment is later.
  let olderEnd = listedAt
  let laterStart = listedAt + 1
  let olderUnlisted: string[] = []
  if (listedAt < 0) {
    const placed = await chain.unlistedAnchor!(retiredDocumentId, rows)
    olderEnd = placed.anchor ?? 0
    laterStart = placed.anchor === null ? 0 : placed.anchor + 1
    olderUnlisted = placed.older
  }
  // Oldest first, walked newest first: the listed segments older than the
  // place, then the heads folded before the retired head into its product.
  for (const documentId of [...ordered.slice(0, olderEnd), ...olderUnlisted].reverse()) {
    if (!remaining().length) break
    const row = rows.get(retirementKey(kind, documentId))
    const atHeads = forwardsLateWrites(row) ? row.retirementHeads : null
    const values = await chain.values(documentId, remaining(), atHeads)
    const lent: string[] = []
    for (const id of remaining()) {
      const value = values.get(id)
      if (isEntity(value)) {
        found.set(id, plain(value))
        lent.push(id)
      }
    }
    if (removed && chain.detectsDeletion && atHeads && lent.length) {
      const live = await chain.values(documentId, lent, null)
      const gone = lent.filter((id) => !live.has(id))
      // Deleted since the lent base — unless a segment AFTER the lender (the
      // retired head aside) holds the entity live: that value was written
      // after the deletion (an undo, an edit since), and the late put must
      // not override it (review round 5, executed). An unlisted lender (a
      // fold source) sits at its anchor.
      const lenderAt = ordered.indexOf(documentId)
      const after = ordered.slice(lenderAt >= 0 ? lenderAt + 1 : Math.max(olderEnd, 0))
        .filter((segment) => segment !== retiredDocumentId)
      let stale = gone
      for (const segment of after) {
        if (!stale.length) break
        const held = await chain.values(segment, stale, null)
        stale = stale.filter((id) => !held.has(id))
      }
      for (const id of stale) removed.add(id)
    }
  }
  const later = ordered.slice(laterStart)
  if (!remaining().length || !later.length) return found
  const { rows: captured } = await db.query<{ document_id: string; entity_id: string; data: Entity | null }>(
    `SELECT document_id, entity_id, data FROM read_model_overlay_entity_bases
      WHERE landscape_id = $1 AND version_id = $2 AND collection = $3 AND existed
        AND document_id = ANY($4::text[]) AND entity_id = ANY($5::text[])`,
    [key.landscapeId, key.versionId, kind, later, remaining()],
  )
  const position = new Map(later.map((documentId, index) => [documentId, index]))
  const best = new Map<string, { at: number; data: Entity }>()
  for (const row of captured) {
    const index = position.get(row.document_id)
    if (index === undefined || !row.data) continue
    const seen = best.get(row.entity_id)
    if (!seen || index < seen.at) best.set(row.entity_id, { at: index, data: row.data })
  }
  for (const [id, { data }] of best) if (!found.has(id)) found.set(id, plain(data))
  return found
}
