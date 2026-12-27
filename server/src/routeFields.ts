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
 * Where a DiagramDoc keeps the route of a line: a direct connection's in the
 * fields `route:<connection id>` and `route3d:<connection id>` of the document,
 * a derived one's in its map `lowerRouting`. What each holds and why is in
 * `src/lib/automerge/routeFields.ts`, whose test compares the two modules (each
 * image is built from its own `src`, so neither can import the other).
 *
 * Everything outside the document (`ro_diagrams.data`, the HTTP answers, a
 * draft's comparison) holds the gathered form.
 */
type Fields = Record<string, unknown>
const FLAT = 'route:'
const BOARD = 'route3d:'

const isDerivedKey = (key: string): boolean => key.includes('→')
export const isRouteField = (field: string): boolean => field.startsWith(FLAT) || field.startsWith(BOARD)

const half = (route: object, board: boolean): Fields =>
  Object.fromEntries(Object.entries(route).filter(([name]) => name.endsWith('3d') === board))

/** The fields that hold `route` when all of it is written. */
function routeFieldsOf(connectionId: string, route: object): Fields {
  const board = half(route, true)
  if (Object.keys(board).length === 0) return { [FLAT + connectionId]: route }
  return { [FLAT + connectionId]: half(route, false), [BOARD + connectionId]: board }
}

function routeOf(doc: Fields, connectionId: string): object | undefined {
  const flat = doc[FLAT + connectionId] as object | undefined
  const board = doc[BOARD + connectionId] as object | undefined
  if (!flat || !board) return flat ?? board
  return { ...half(flat, false), ...half(board, true) }
}

/** The fields of a document with every route in `lowerRouting`. The same
 * reference when it holds no direct one. */
export function gatherRoutes<T extends object>(fields: T): T {
  const names = Object.keys(fields).filter(isRouteField)
  if (names.length === 0) return fields
  const out: Fields = { ...(fields as Fields) }
  const routes: Fields = { ...(out.lowerRouting as object | undefined) }
  for (const name of names) {
    const connectionId = name.slice(name.indexOf(':') + 1)
    routes[connectionId] = routeOf(fields as Fields, connectionId)
    delete out[name]
  }
  out.lowerRouting = routes
  return out as T
}

/** The reverse: `fields` as a new document holds them. Gathered first: a row
 * written by a server from before this one can hold a route in both forms. */
export function spreadRoutes<T extends object>(fields: T): T {
  const { lowerRouting, ...rest } = gatherRoutes(fields) as T & { lowerRouting?: object }
  if (!lowerRouting) return fields
  const derived: Fields = {}
  const out: Fields = { ...rest, lowerRouting: derived }
  for (const [key, route] of Object.entries(lowerRouting)) {
    if (isDerivedKey(key)) derived[key] = route
    else Object.assign(out, routeFieldsOf(key, route as object))
  }
  return out as T
}

const same = (a: Fields, b: Fields): boolean =>
  JSON.stringify(Object.entries(a).sort()) === JSON.stringify(Object.entries(b).sort())

/**
 * Write `route` as `key`'s in a document being changed; none removes it. `was` is
 * the route the caller read there: a half that is the same in both is not written,
 * or it would undo a colleague's edit of it that arrived since, or is on its way.
 * When both are the same, nothing is, wherever the route is held.
 * As in `src/lib/automerge/routeWrites.ts`: the half with no field of its own goes
 * with the other one (`putRoute`), and only what is there is deleted (`remove`).
 */
export function setRoute(doc: Fields, key: string, route: unknown, was?: unknown): void {
  const map = doc.lowerRouting as Fields | undefined
  if (isDerivedKey(key) && route !== undefined) {
    if (!map) doc.lowerRouting = {}
    // Read again: the inserted map is wrapped in the change proxy.
    ;(doc.lowerRouting as Fields)[key] = route
    return
  }
  const [flat, board] = [FLAT + key, BOARD + key]
  const [edits2d, edits3d] = [false, true].map((space) => !same(half(route ?? {}, space), half(was ?? {}, space)))
  if (route !== undefined && was !== undefined && !edits2d && !edits3d) return
  if (map && key in map) delete map[key]
  if (route === undefined || (edits2d && edits3d)) {
    const fields = route === undefined ? {} : routeFieldsOf(key, route as object)
    for (const field of [flat, board]) {
      if (field in fields) doc[field] = fields[field]
      else if (field in doc) delete doc[field]
    }
  } else if (edits3d) doc[board] = flat in doc ? half(route as object, true) : route
  else if (edits2d || !(flat in doc || board in doc)) doc[flat] = board in doc ? half(route as object, false) : route
}
