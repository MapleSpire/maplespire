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

import { decodeChange, getAllChanges, getObjectId, hasHeads, topoHistoryTraversal, view, type Doc } from '@automerge/automerge'
import { deepEqualPlain } from './entityIntents'
import { MEMBER_LISTS, type DiagramMemberIntent, type MemberLayout, type MemberList } from './diagramMemberIntents'

/**
 * What a DiagramDoc's history says about its members. A new version's
 * diagram is either a copy by value (a fresh document whose FIRST change holds
 * the copied state) or a copy with the whole history (summary workspaces, same
 * first change as its source); the two are read differently.
 */

export type DiagramMembers = Record<MemberList, string[]>

export function membersOf(doc: unknown): DiagramMembers {
  const lists = (doc ?? {}) as Partial<Record<MemberList, readonly unknown[]>>
  return Object.fromEntries(MEMBER_LISTS.map((list) => [list, [...(lists[list] ?? [])].map(String)])) as DiagramMembers
}

/** A document value never changes, and neither does its first change. */
const firstChanges = new WeakMap<object, string>()

export function firstChangeOf(doc: unknown): string | undefined {
  const known = firstChanges.get(doc as object)
  if (known) return known
  const first = topoHistoryTraversal(doc as Doc<unknown>)[0]
  if (first) firstChanges.set(doc as object, first)
  return first
}

/** The document already went through a write that expressed this gesture.
 * Change hashes name their content, so a copy that kept the history of the
 * document the gesture was written in answers for it too. */
export function holdsGesture(doc: unknown, record: Pick<DiagramMemberIntent, 'expressedIn'>): boolean {
  return Object.values(record.expressedIn ?? {})
    .some((heads) => heads.length > 0 && hasHeads(doc as Doc<unknown>, heads))
}

/** The diagram when its version was copied, and since. */
export interface CopyReference {
  had(list: MemberList, id: string): boolean
  /** Put on the diagram after the copy, by anyone, even if taken off again. */
  listedSince(list: MemberList, id: string): boolean
}

/** The copy kept the history, or nothing says it did not: only the source
 * tells where it was cut. */
export function needsSourceDocument(doc: unknown, record: Pick<DiagramMemberIntent, 'sourceFirstChange'>): boolean {
  return record.sourceFirstChange === undefined || record.sourceFirstChange === firstChangeOf(doc)
}

/** The state `doc` was copied with. `source` is the document the gesture was
 * made on, needed by a copy that kept the history; null without it. */
export function copyReference(
  doc: unknown,
  record: Pick<DiagramMemberIntent, 'sourceFirstChange'>,
  source: unknown,
): CopyReference | null {
  const history = topoHistoryTraversal(doc as Doc<unknown>)
  if (history.length === 0) return null
  if (!needsSourceDocument(doc, record)) return referenceAt(doc, new Set([history[0]]))
  if (!source) return null
  if (firstChangeOf(source) !== history[0]) return referenceAt(doc, new Set([history[0]]))
  const theirs = new Set(topoHistoryTraversal(source as Doc<unknown>))
  return referenceAt(doc, new Set(history.filter((hash) => theirs.has(hash))))
}

interface DecodedOp { action: string; obj: string; key?: string | null; value?: unknown }
interface Decoded { hash: string; deps: string[]; actor: string; startOp: number; ops: DecodedOp[] }

/** `copied`: the changes the copy was made of, a prefix closed by dependency. */
function referenceAt(doc: unknown, copied: ReadonlySet<string>): CopyReference {
  const changes = getAllChanges(doc as Doc<unknown>).map((raw) => decodeChange(raw) as unknown as Decoded)
  const inner = new Set(changes.filter((change) => copied.has(change.hash)).flatMap((change) => change.deps))
  const heads = [...copied].filter((hash) => !inner.has(hash))
  const then = membersOf(view(doc as Doc<unknown>, heads))
  const had = Object.fromEntries(MEMBER_LISTS.map((list) => [list, new Set(then[list])])) as Record<MemberList, Set<string>>
  const since = listedIn(changes, copied)
  return {
    had: (list, id) => had[list].has(id),
    listedSince: (list, id) => since[list].has(id),
  }
}

/** Every id a change outside `except` put in a member list. An entry is either
 * a scalar or a text object filled in the same change. */
function listedIn(changes: readonly Decoded[], except: ReadonlySet<string>): Record<MemberList, Set<string>> {
  const lists = new Map<string, MemberList>()
  const texts = new Map<string, { list: MemberList; text: string }>()
  for (const change of changes) {
    const counted = !except.has(change.hash)
    change.ops.forEach((op, index) => {
      const opId = `${change.startOp + index}@${change.actor}`
      if (op.obj === '_root' && op.action === 'makeList' && (MEMBER_LISTS as readonly unknown[]).includes(op.key)) {
        lists.set(opId, op.key as MemberList)
        return
      }
      if (!counted) return
      const list = lists.get(op.obj)
      const open = texts.get(op.obj)
      if (list && op.action === 'makeText') texts.set(opId, { list, text: '' })
      else if (typeof op.value !== 'string' || op.action !== 'set') return
      else if (list) texts.set(opId, { list, text: op.value })
      else if (open) open.text += op.value
    })
  }
  const listed: Record<MemberList, Set<string>> = { objectIds: new Set(), connectionIds: new Set(), groupIds: new Set() }
  for (const { list, text } of texts.values()) listed[list].add(text)
  return listed
}

export type PlaceLayer = 'layouts' | 'layouts3d'

type PlaceStamp = Partial<Record<PlaceLayer, Record<string, number>>>

/** the message of a change that writes places late: when the user gave
 * each. The change's own time stays the time of the write, which every other
 * reader of the history relies on. It starts with words: a tab of the version
 * before this one shows the message in the diagram's history (`listHistory`
 * hides it since). */
const PLACE_STAMP = 'Shapes moved earlier, saved now · '
export function placeStamp(places: ReadonlyArray<{ id: string; layer: PlaceLayer; at: number }>): string {
  const stamp: PlaceStamp = {}
  for (const { id, layer, at } of places) {
    if (!stamp[layer]) stamp[layer] = {}
    const layers = stamp[layer]
    layers[id] = at
  }
  return PLACE_STAMP + JSON.stringify({ placesAt: stamp })
}

export function readPlaceStamp(message: string | null | undefined): PlaceStamp | undefined {
  if (!message?.startsWith(PLACE_STAMP)) return undefined
  try {
    return (JSON.parse(message.slice(PLACE_STAMP.length)) as { placesAt?: PlaceStamp }).placesAt ?? undefined
  } catch {
    return undefined
  }
}

export interface GivenPlace {
  place: MemberLayout
  /** In ms, the end of the second it was written in, or when its writer says
   * it was given. Undefined: nothing says when. */
  at?: number
  /** The actor that gave it. */
  by?: string
  /** The place it had just before, for whoever gave this one: where they
   * started from. Null: it had none. Undefined: the document starts with this
   * place, nothing says. */
  before: () => MemberLayout | null | undefined
  /** Every place it had before this one, the last first. */
  earlier: () => MemberLayout[]
}

/** One operation on a map: what it put under `key`, and what it replaced. */
interface MapOp {
  op: number
  actor: string
  /** Of its change, in the history. */
  position: number
  key: string
  /** The map it made; otherwise the value it set. */
  made?: string
  value?: unknown
  pred: readonly string[]
}

/** Automerge's order: the operation's counter, then its actor. */
const isLater = (a: MapOp, b: MapOp) => a.op > b.op || (a.op === b.op && a.actor > b.actor)

const latest = (ops: ReadonlyArray<MapOp | undefined>) =>
  ops.reduce<MapOp | undefined>((a, b) => (b && (!a || isLater(b, a)) ? b : a), undefined)

/**
 * The place a document gives a member, and the change that gave it: the last
 * that made it or moved it, in the document's own order and not by the clocks.
 * One that wrote the same place again gave nothing. The history is read once,
 * at the first question; a place is then found from the operations, not by
 * reading the document again at each change.
 */
export function placesGiven(doc: unknown): (layer: PlaceLayer, id: string) => GivenPlace | undefined {
  let changes: Array<{ time?: number; actor: string; first: boolean; stamp?: PlaceStamp }> | undefined
  const byId = new Map<string, MapOp>()
  /** Per map, the last operation under each key. */
  const maps = new Map<string, Map<string, MapOp>>()
  const read = () => getAllChanges(doc as Doc<unknown>).map((raw, position) => {
    const change = decodeChange(raw) as unknown as Decoded & { time?: number; message?: string | null }
    change.ops.forEach((source, index) => {
      if (typeof source.key !== 'string' || (source.action !== 'makeMap' && source.action !== 'set')) return
      const op = change.startOp + index
      const opId = `${op}@${change.actor}`
      const one: MapOp = {
        op, actor: change.actor, position, key: source.key, pred: (source as { pred?: string[] }).pred ?? [],
        ...(source.action === 'makeMap' ? { made: opId } : { value: source.value }),
      }
      byId.set(opId, one)
      if (!maps.has(source.obj)) maps.set(source.obj, new Map())
      const keys = maps.get(source.obj)!
      if (latest([keys.get(source.key), one]) === one) keys.set(source.key, one)
    })
    return { time: change.time, actor: change.actor, first: change.deps.length === 0, stamp: readPlaceStamp(change.message) }
  })
  /** `one`, or what it replaced as long as a change of `undone` had put it. */
  const without = (one: MapOp | undefined, undone: ReadonlySet<number>): MapOp | undefined => {
    let kept = one
    while (kept && undone.has(kept.position)) kept = latest(kept.pred.map((id) => byId.get(id)))
    return kept
  }
  const inside = (one: MapOp, undone: ReadonlySet<number>) =>
    [...(maps.get(one.made ?? '')?.values() ?? [])].flatMap((child) => without(child, undone) ?? [])
  const valueOf = (one: MapOp, undone: ReadonlySet<number>): unknown => (one.made === undefined ? one.value
    : Object.fromEntries(inside(one, undone).map((child) => [child.key, valueOf(child, undone)])))
  const lastIn = (one: MapOp, undone: ReadonlySet<number>): MapOp =>
    latest([one, ...inside(one, undone).map((child) => lastIn(child, undone))])!

  return (layer, id) => {
    const place = (doc as Partial<Record<PlaceLayer, Record<string, MemberLayout>>> | undefined)?.[layer]?.[id]
    if (!place) return undefined
    changes ??= read()
    const made = byId.get(String(getObjectId(place)))
    if (!made) return { place, before: () => undefined, earlier: () => [] }
    const undone = new Set<number>()
    for (;;) {
      const now = without(made, undone)!
      const { position } = lastIn(now, undone)
      const giver = changes[position]!
      undone.add(position)
      const earlier = without(made, undone)
      const before = giver.first ? undefined : earlier ? valueOf(earlier, undone) as MemberLayout : null
      if (before && deepEqualPlain(before, place)) continue
      const written = giver.time ? giver.time * 1000 + 999 : undefined
      return {
        place, by: giver.actor, before: () => before,
        earlier: () => {
          const gone = new Set(undone)
          const places: MemberLayout[] = []
          for (let one = without(made, gone); one; one = without(made, gone)) {
            places.push(valueOf(one, gone) as MemberLayout)
            gone.add(lastIn(one, gone).position)
          }
          return places
        },
        at: written === undefined ? undefined : Math.min(written, giver.stamp?.[layer]?.[id] ?? written),
      }
    }
  }
}
