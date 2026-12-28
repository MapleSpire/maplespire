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

import type { CopyReference, DiagramMembers } from './diagramMemberHistory'
import type { DiagramMemberIntent, MemberLayout, MemberList } from './diagramMemberIntents'
import { deepEqualPlain } from './entityIntents'

/**
 * What to do with the pending membership records of ONE diagram.
 *
 * A record made in this version is applied as it is. A CARRIED one is decided
 * against the copy, so a colleague's gesture in the new version is never
 * undone: what they contradict becomes a row to review. Pure: no document, no
 * store, no request.
 */

/** Why a gesture was not applied, or needs a word. */
export type MemberRowReason =
  /** Wanted on; someone took it off in the new version. */
  | 'taken-off'
  /** Wanted off; the new version lists it though its copy did not. */
  | 'put-back'
  /** Wanted off; someone connected it on this diagram (owner's choice A). */
  | 'connected'
  /** The document it was copied from cannot be read. */
  | 'unknown-copy'
  /** A connection whose end is not on the diagram. */
  | 'end-off'
  /** The entity itself was deleted in the new version. */
  | 'entity-deleted'
  /** Two tabs, opposite gestures, no order: kept, the removal is offered. */
  | 'contested'

export interface MemberRow {
  record: DiagramMemberIntent
  reason: MemberRowReason
  /** `connected`: the connections nobody here took off. */
  connectionIds: string[]
  /** Settled by the row: the record, and what stays or goes with it. */
  covered: DiagramMemberIntent[]
}

export interface MemberReplayInput {
  /** Pending records of the diagram. */
  records: readonly DiagramMemberIntent[]
  now: DiagramMembers
  /** The document's history already holds this gesture. */
  holds(record: DiagramMemberIntent): boolean
  /** Null: unreadable. Asked only when the answer decides something. */
  copy(record: DiagramMemberIntent): CopyReference | null
  entity(list: MemberList, id: string): 'present' | 'deleted' | 'unknown'
  /** A connection's ends, when known. */
  ends(connectionId: string): { fromId: string; toId: string } | undefined
  /** This user's own deletion of a connection from the model: written in this
   * version, or still due (it may yet be held back for review). */
  deletion?(connectionId: string): 'done' | 'due' | null
  /** Ids of every connection of the model that ends on `id`; null: no answer. */
  incident(id: string): ReadonlySet<string> | null
}

export interface MemberReplayPlan {
  /** Per list, the presence to write. */
  write: Record<MemberList, Map<string, { present: boolean }>>
  /** The places this user gave members they put on: they go over the ones the
   * document has. A member it still lists, taken off and put back where it
   * was, has none: a colleague may have moved it. */
  places: Array<{ id: string; layer: 'layouts' | 'layouts3d'; place: MemberLayout }>
  /** The document says what these want once `write` is applied. */
  expressed: DiagramMemberIntent[]
  rows: MemberRow[]
  /** Nothing is due, and nothing of this user's is lost. */
  settled: DiagramMemberIntent[]
  /** Not decidable yet: stay pending. */
  waiting: DiagramMemberIntent[]
}

export function planMemberReplay(input: MemberReplayInput): MemberReplayPlan {
  const plan: MemberReplayPlan = {
    write: { objectIds: new Map(), connectionIds: new Map(), groupIds: new Map() },
    places: [], expressed: [], rows: [], settled: [], waiting: [],
  }
  const listed = {
    objectIds: new Set(input.now.objectIds), connectionIds: new Set(input.now.connectionIds), groupIds: new Set(input.now.groupIds),
  }
  const ends = input.records.filter((record) => record.list !== 'connectionIds')
  const connections = input.records.filter((record) => record.list === 'connectionIds')
  /** Connections this user took off, alone or with an end. */
  const takenOff = new Set([
    ...connections.filter((record) => !record.present).map((record) => record.id),
    ...ends.filter((record) => !record.present).flatMap((record) => record.removedWith ?? []),
  ])
  const waitingIds = new Set<string>()
  /** Connection id -> the removals it belongs to that did not go through. */
  const stays = new Map<string, MemberRow | 'waiting'>()
  const leaves = new Set<string>()

  const row = (record: DiagramMemberIntent, reason: MemberRowReason, connectionIds: string[] = []): MemberRow => {
    // Contested: written AND offered. The record lives on, the row covers nothing.
    const made = { record, reason, connectionIds, covered: reason === 'contested' ? [] : [record] }
    plan.rows.push(made)
    return made
  }
  const done = (record: DiagramMemberIntent) => {
    plan.expressed.push(record)
    if (record.contested) row(record, 'contested')
  }
  const placeOf = (record: DiagramMemberIntent) => {
    const { list, id, leftAt } = record
    const there = listed[list].has(id)
    if (!record.present || record.carried || (there && !leftAt)) return
    for (const [layer, place, left] of [
      ['layouts', record.layout, leftAt?.layout],
      // The first move in 3D copies every 2D place: a copy is no move.
      ['layouts3d', record.layout3d, leftAt?.layout3d ?? record.layout],
    ] as const) {
      if (place && (!there || (left && !deepEqualPlain(place, left)))) plan.places.push({ id, layer, place })
    }
  }
  const express = (record: DiagramMemberIntent) => {
    placeOf(record)
    const { list, id, present } = record
    // A copy listed twice by a merge is written again: `applyMembers` leaves one.
    if (listed[list].has(id) !== present || (present && input.now[list].indexOf(id) !== input.now[list].lastIndexOf(id))) {
      plan.write[list].set(id, { present })
    }
    if (present) listed[list].add(id)
    else listed[list].delete(id)
    done(record)
  }
  const wait = (record: DiagramMemberIntent) => {
    plan.waiting.push(record)
    waitingIds.add(record.id)
  }
  /** Nothing to decide: done already, or a gesture made in this version. */
  const direct = (record: DiagramMemberIntent): boolean => {
    if (input.holds(record)) {
      done(record)
      return true
    }
    if (record.carried && listed[record.list].has(record.id) !== record.present) return false
    express(record)
    return true
  }
  /** The row that keeps the member, or null: gone, or never this user's. */
  const settleRemoval = (record: DiagramMemberIntent): MemberRow | null => {
    const copy = input.copy(record)
    if (!copy) return row(record, 'unknown-copy')
    if (copy.had(record.list, record.id)) {
      express(record)
      return null
    }
    // Someone else put it there: left. Only worth a word if this user had
    // seen it on the diagram.
    if (record.base) return row(record, 'put-back')
    plan.settled.push(record)
    return null
  }
  const settleAdd = (record: DiagramMemberIntent) => {
    const entity = input.entity(record.list, record.id)
    if (entity === 'unknown') return wait(record)
    if (entity === 'deleted') return void row(record, 'entity-deleted')
    const copy = input.copy(record)
    if (!copy) return void row(record, 'unknown-copy')
    // Contested: it may be off the copy by this user's own other gesture.
    if ((record.base && !record.contested) || copy.had(record.list, record.id) || copy.listedSince(record.list, record.id)) {
      return void row(record, 'taken-off')
    }
    express(record)
  }

  for (const record of ends) {
    const with_ = record.present ? [] : record.removedWith ?? []
    if (direct(record)) {
      if (!record.present) with_.forEach((id) => leaves.add(id))
      continue
    }
    if (record.present) {
      settleAdd(record)
      continue
    }
    const others = input.now.connectionIds.filter((id) => !takenOff.has(id) && input.deletion?.(id) !== 'done')
    const incident = others.length > 0 ? input.incident(record.id) : new Set<string>()
    const drawn = [...new Set(others.filter((id) => incident?.has(id)))]
    if (!incident || drawn.some((id) => input.deletion?.(id) === 'due')) {
      wait(record)
      with_.forEach((id) => stays.set(id, stays.get(id) ?? 'waiting'))
      continue
    }
    const kept = drawn.length > 0 ? row(record, 'connected', drawn) : settleRemoval(record)
    if (kept) with_.forEach((id) => stays.set(id, kept))
    else with_.forEach((id) => leaves.add(id))
  }

  for (const record of connections) {
    if (record.present) {
      if (direct(record)) continue
      const known = input.ends(record.id) ?? (record.fromId && record.toId ? { fromId: record.fromId, toId: record.toId } : undefined)
      if (!known || waitingIds.has(known.fromId) || waitingIds.has(known.toId)) wait(record)
      else if (![known.fromId, known.toId].every((id) => listed.objectIds.has(id) || listed.groupIds.has(id))) row(record, 'end-off')
      else settleAdd(record)
      continue
    }
    // Taken off WITH an end that stays: it stays too, unless its other end
    // goes. One decision, one row (the end's).
    const kept = leaves.has(record.id) ? undefined : stays.get(record.id)
    if (kept && record.carried && listed.connectionIds.has(record.id) && !input.holds(record)) {
      if (kept === 'waiting') wait(record)
      else kept.covered.push(record)
      continue
    }
    if (!direct(record)) settleRemoval(record)
  }
  return plan
}
