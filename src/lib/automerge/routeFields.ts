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
 * Where a DiagramDoc keeps the route of a line (`Diagram.lowerRouting`).
 *
 * A DERIVED connection's stays in the map `lowerRouting`, attribute by attribute,
 * where documents already hold it. A DIRECT connection's is in fields of the
 * document itself, each ONE value, always assigned whole (`routeWrites.ts`):
 *
 *   `route:<id>`    its 2D route, and its 3D one while the field below is absent
 *   `route3d:<id>`  its 3D route, and its 2D one while the field above is absent
 *
 * Not in the map, because older documents lack it: two people who each create a
 * map before their changes meet make two under one key, Automerge shows one, and
 * every route in the other is gone from the screen. The builds already in use
 * create that map too, so nothing this build does can prevent the second one.
 *
 * Whole, because two people re-routing one line would otherwise end with the
 * anchors of one and the bends of the other. Owner's rule, 2026-12-24: the last
 * route written wins.
 *
 * Two fields, because a 2D edit and a 3D one of the same line are both kept. What
 * the other space shows, when it has no field, travels in the edited one: as a copy
 * in its own, it could win over a colleague's edit. `routeFields.test.ts` has a
 * control for each of the three.
 *
 * The rest of the application sees one map: gathered where a document is read
 * (`diagramDocToDiagram`), spread where one is made. The server does the same
 * (`server/src/routeFields.ts`; its `ro_diagrams` rows hold the gathered form).
 */
export const ROUTE_FIELD_PREFIX = 'route:'
export const ROUTE_3D_FIELD_PREFIX = 'route3d:'

type Fields = Record<string, unknown>
type Space = '2d' | '3d'

/** A derived connection's key names its two ends, `from→to` (`lowerPairKey`). A
 * direct connection with such an id would be kept in the map too. */
export const isDerivedKey = (key: string): boolean => key.includes('→')
export const routeField = (connectionId: string, space: Space = '2d'): string =>
  (space === '3d' ? ROUTE_3D_FIELD_PREFIX : ROUTE_FIELD_PREFIX) + connectionId
export const isRouteField = (field: string): boolean =>
  field.startsWith(ROUTE_FIELD_PREFIX) || field.startsWith(ROUTE_3D_FIELD_PREFIX)

/** The attributes of `route` that belong to `space` (`LOWER_ROUTING_FIELDS_3D`
 * all end in `3d`, and no 2D one does). */
export function routeHalf(route: object, space: Space): Fields {
  return Object.fromEntries(Object.entries(route).filter(([name]) => name.endsWith('3d') === (space === '3d')))
}

/** The fields that hold `route` when all of it is written. */
export function routeFieldsOf(connectionId: string, route: object): Fields {
  const board = routeHalf(route, '3d')
  if (Object.keys(board).length === 0) return { [routeField(connectionId)]: route }
  return { [routeField(connectionId)]: routeHalf(route, '2d'), [routeField(connectionId, '3d')]: board }
}

/** The route the fields of `doc` hold for a direct connection. */
export function routeOf(doc: object, connectionId: string): object | undefined {
  const flat = (doc as Fields)[routeField(connectionId)] as object | undefined
  const board = (doc as Fields)[routeField(connectionId, '3d')] as object | undefined
  if (!flat || !board) return flat ?? board
  return { ...routeHalf(flat, '2d'), ...routeHalf(board, '3d') }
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
    routes[connectionId] = routeOf(fields, connectionId)
    delete out[name]
  }
  out.lowerRouting = routes
  return out as T
}

/** The reverse: `fields` as a new document holds them. Gathered first, as on the
 * server, whose rows can hold a route in both forms. */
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
