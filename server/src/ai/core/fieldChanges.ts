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
import { clonePlain, PARTIAL, type ShownCollection } from './modelOps.js'
import { AiToolError, type AiToolCtx } from './toolContext.js'

/**
 * The fields that differ between two versions of an element, and what follows
 * from them for an AI update (`entityUpdates.ts`): the change made in
 * place, and the refusal of a field somebody else changed since the AI's read.
 */

export type Plain = Record<string, unknown>
type Path = readonly string[]

/** `from` absent: the field is new. `to` absent: it is removed. */
export type FieldChange =
  | { path: Path; from: unknown; to: unknown }
  | { path: Path; added: unknown[]; removed: unknown[] }

const isMap = (value: unknown): value is Plain =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** Not what a map inherits: a property may be called `constructor`. */
const own = (map: Plain, key: string): unknown => (Object.hasOwn(map, key) ? map[key] : undefined)

const has = (list: readonly unknown[], value: unknown) => list.some((item) => isDeepStrictEqual(item, value))

/** What differs between two plain values, map by map. A list is compared by
 * its elements; one that only changed its order has no added nor removed. */
export function fieldChanges(from: unknown, to: unknown, path: Path = []): FieldChange[] {
  if (isDeepStrictEqual(from, to)) return []
  if (isMap(from) && isMap(to)) {
    return [...new Set([...Object.keys(from), ...Object.keys(to)])]
      .flatMap((key) => fieldChanges(own(from, key), own(to, key), [...path, key]))
  }
  if (Array.isArray(from) && Array.isArray(to)) {
    return [{ path, added: to.filter((v) => !has(from, v)), removed: from.filter((v) => !has(to, v)) }]
  }
  return [{ path, from, to }]
}

/** Make the live list equal `to`, touching only the elements that differ. */
function patchList(list: unknown[], from: readonly unknown[], to: readonly unknown[]): void {
  const now = [...from]
  for (let i = now.length - 1; i >= 0; i -= 1) {
    if (has(to, now[i])) continue
    list.splice(i, 1)
    now.splice(i, 1)
  }
  let start = 0
  while (start < now.length && start < to.length && isDeepStrictEqual(now[start], to[start])) start += 1
  let end = 0
  while (end < now.length - start && end < to.length - start
    && isDeepStrictEqual(now[now.length - 1 - end], to[to.length - 1 - end])) end += 1
  const drop = now.length - start - end
  const insert = to.slice(start, to.length - end)
  if (drop || insert.length) list.splice(start, drop, ...insert)
}

/** Turn `target`, a live map that reads as `from`, into `to`. */
export function patchInPlace(target: Plain, from: Plain, to: Plain): void {
  for (const key of Object.keys(from)) if (!Object.hasOwn(to, key)) delete target[key]
  for (const [key, value] of Object.entries(to)) {
    const before = own(from, key)
    if (isDeepStrictEqual(before, value)) continue
    if (isMap(before) && isMap(value)) patchInPlace(target[key] as Plain, before, value)
    else if (Array.isArray(before) && Array.isArray(value)) patchList(target[key] as unknown[], before, value)
    else target[key] = value
  }
}

const at = (value: unknown, path: Path): unknown =>
  path.reduce<unknown>((inner, key) => (isMap(inner) ? own(inner, key) : undefined), value)

/** Written by every update, never chosen by anybody. */
const isStamp = ({ path }: FieldChange) => path.length === 1 && path[0] === 'updatedAt'

/** Did the AI see what `path` holds, a value or nothing? See {@link PARTIAL}. */
function isSeen(known: unknown, path: Path): boolean {
  let inner = known
  for (const key of path) {
    if (!isMap(inner)) return true
    if (!Object.hasOwn(inner, key)) return !inner[PARTIAL]
    inner = inner[key]
  }
  return true
}

/** Written along with another field, which says it all: an order beside its
 * entries, a line added to a history. Not the artwork of an icon: the lists show
 * the icon without it, and a colleague may have changed it alone. */
const follows = ({ path }: FieldChange) => ['tagOrder', 'technologyUsageOrder', 'history'].includes(path[0]!)

/** Filled when absent, which nobody chose: the place of an object put on a
 * diagram, the artwork of an icon that changes, the label of an object that
 * predates labels, set by the first change of its description. */
const fills = ({ path }: FieldChange, changes: readonly FieldChange[]) =>
  path[0] === 'position' || changes.some((other) =>
    (path[0] === 'iconAssignment' && other.path[0] === 'icon') || (path[0] === 'shortDescription' && other.path[0] === 'description'))

/** A change of something the AI did not see, that it must be shown first. */
function isBlind(known: unknown, change: FieldChange, changes: readonly FieldChange[]): boolean {
  if (isSeen(known, change.path) || follows(change)) return false
  return 'added' in change ? change.added.length + change.removed.length > 0 : change.from !== undefined || !fills(change, changes)
}

/** `changes` made to a value, which is itself not touched. */
export const withChanges = (changes: readonly FieldChange[]) => (value: unknown): unknown => {
  const root = { value: structuredClone(value) } as Plain
  for (const change of changes) {
    const path = ['value', ...change.path]
    const last = path.pop()!
    let parent = root
    for (const key of path) {
      if (!isMap(own(parent, key))) parent[key] = parent[PARTIAL] ? { [PARTIAL]: true } : {}
      parent = parent[key] as Plain
    }
    if ('added' in change) {
      // Entries added to a list the AI never saw do not show it that list.
      if (parent[PARTIAL] && !Object.hasOwn(parent, last)) continue
      const list = Array.isArray(parent[last]) ? parent[last] : []
      parent[last] = [...list.filter((v) => !has(change.removed, v)), ...change.added]
    } else parent[last] = change.to // undefined: known to hold nothing
  }
  return root.value
}

/**
 * Refuse, before anything is written, a change of a field that no longer has
 * the value the AI knew, or that a conversation's AI was not shown since the
 * user's last message. `read`: the element as the tool read it, for a caller
 * whose reads this server does not know. `changes`: from `current` to the value
 * to write. In a map or a list, only the same entry counts.
 */
export function assertNotChangedSince(
  { session, begunAt = session.clock }: AiToolCtx, coll: ShownCollection, id: string, read: unknown, current: unknown, changes: readonly FieldChange[],
): void {
  const known = session.knownOf(coll, id, begunAt, read)
  let moved = false
  const blind = new Set(changes.filter((change) => !isStamp(change) && isBlind(known, change, changes)))
  const conflicts = changes.filter((change) => {
    if (isStamp(change)) return false
    if (blind.has(change)) return true
    if (!isSeen(known, change.path)) return false
    const before = at(known, change.path)
    if ('added' in change) {
      const list = Array.isArray(before) ? before : []
      if (!change.added.some((v) => has(list, v)) && change.removed.every((v) => has(list, v))) return false
    } else if (isDeepStrictEqual(before === undefined ? before : clonePlain(before), change.from)) return false
    moved = true
    return true
  }).map((change) => {
    // Each call gives a new technology usage a new id: only the whole map says which are there.
    const path = change.path[0] === 'technologyUsages' && change.path.length === 2 && !('added' in change) && change.from === undefined ? ['technologyUsages'] : change.path
    return { path, from: undefined, to: at(current, path), blind: blind.has(change) }
  })
  if (!conflicts.length) return
  // The refusal gives these values: repeated after it, the call is a choice.
  // Whole, however long: no other tool returns a domain's description uncut.
  session.learnTold(coll, id, withChanges(conflicts))
  throw new AiToolError(
    (moved ? `somebody changed the same field of "${id}" since you read it, so nothing was written. Current value — `
      : `you have not read this field of "${id}" since the user's last message, and somebody may have changed it, so nothing was written. Current value — `)
      + `${conflicts.map(({ path, to, blind }) => `${path.join('.')}${moved && blind ? ' (you had not read it)' : ''}: ${JSON.stringify(to) ?? 'no value'}`).join('; ')}. `
      + 'Keep what the other person did, and repeat the call only if your change is still right.',
    409,
  )
}

/** The previous value of what an update replaced, for its answer: a caller
 * whose read this server does not know (REST, MCP) must still be told. `null`:
 * there was none, which may be a colleague's choice too. */
export function replacedValues(changes: readonly FieldChange[]): Plain | undefined {
  const replaced = changes.flatMap((change): Array<[string, unknown]> => {
    if (isStamp(change) || follows(change)) return []
    const { added = [], removed = [] } = 'added' in change ? change : {}
    if ('added' in change && !added.length && !removed.length) return []
    if (change.path.join() === 'iconAssignment' && !('added' in change) && change.from === undefined && fills(change, changes)) return []
    return [[change.path.join('.'), 'added' in change ? { added, removed } : change.from ?? null]]
  })
  return replaced.length ? Object.fromEntries(replaced) : undefined
}
