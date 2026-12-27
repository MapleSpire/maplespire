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

/** Writes of the routes of direct connections into a DiagramDoc being changed.
 * Where they are kept, and why each field is one value: `routeFields.ts`. */
import type { LowerConnectionRouting } from '../../types'
import { forkLowerRouting3d, mirrors2d, type LowerRoutingSpace } from '../diagrams/lowerRouting'
import { DIAGRAM_DOC_SCHEMA } from './knownKeys'
import { applyOwed, type Owed } from './localDocEdits'
import { reconcile, reconcileIsNoop, reconcileKey, schemaOfKey, type StructSchema } from './reconcile'
import { gatherRoutes, isDerivedKey, isRouteField, routeField, routeFieldsOf, routeHalf, routeOf } from './routeFields'

type Plain = Record<string, unknown>

/** The attributes of a route, as ONE value (as for a shape's box): assigned
 * whole, not at all if equal, with what a newer build put in it kept. */
const ROUTE = Object.freeze({
  ...(schemaOfKey(DIAGRAM_DOC_SCHEMA.fields.lowerRouting, '*') as StructSchema),
  atomic: true as const,
})

/** Only what is there: a change whose one effect is the `delete` of an absent key
 * makes Automerge 3.2.6 fail on the next one received from a higher actor id (20
 * of 20 runs, 2026-12-24; `routeFields.test.ts`). */
function remove(container: Plain | undefined, key: string): void {
  if (container && key in container) delete container[key]
}

const says3d = (route: object | undefined): boolean =>
  route !== undefined && Object.keys(routeHalf(route, '3d')).length > 0

/** What the document holds for a direct connection, wherever it is. */
export function heldRoute(doc: Plain, connectionId: string): LowerConnectionRouting | undefined {
  return (routeOf(doc, connectionId) ?? (doc.lowerRouting as Plain | undefined)?.[connectionId]) as LowerConnectionRouting | undefined
}

/**
 * Give a direct connection `route` (none removes it). With `space`, only that
 * space's half is an edit: its field alone is written, and the other half goes
 * with it while it has no field of its own. A 3D field that says nothing (what
 * undoing a first 3D edit leaves) means "as in 2D" and would hide the board a 2D
 * edit freezes: removed, not given the copy, which could win over an edit a
 * colleague is making of it. An empty 2D field is a route, a line without bends:
 * it stays.
 */
export function putRoute(doc: Plain, connectionId: string, route: object | undefined, space?: LowerRoutingSpace): void {
  if (route && space) {
    const twin = routeField(connectionId, space === '3d' ? '2d' : '3d')
    if (space === '2d' && says3d(route) && !says3d(doc[twin] as object | undefined)) remove(doc, twin)
    reconcileKey(doc, routeField(connectionId, space), twin in doc ? routeHalf(route, space) : route, ROUTE)
  } else {
    const fields = route ? routeFieldsOf(connectionId, route) : {}
    for (const field of [routeField(connectionId), routeField(connectionId, '3d')]) {
      if (field in fields) reconcileKey(doc, field, fields[field], ROUTE)
      else remove(doc, field)
    }
  }
  // Left there by a server from before these fields, which copied a row as it was.
  remove(doc.lowerRouting as Plain | undefined, connectionId)
}

/** Reconcile a whole document toward `target` (`diagramToDiagramDoc`), whose
 * store shows the document as it is now: a half that differs is an edit. The
 * recorded edits go first (`applyPlacementSnapshotToDiagramDoc`): only they tell
 * the half that was edited from the one that came with it. */
export function reconcileDiagramDoc(doc: Plain, target: Plain): void {
  const held = { ...(gatherRoutes(doc).lowerRouting as Record<string, LowerConnectionRouting> | undefined) }
  const wanted = (gatherRoutes(target).lowerRouting ?? {}) as Record<string, LowerConnectionRouting>
  const fields: Plain = Object.fromEntries(Object.entries(target).filter(([key]) => !isRouteField(key)))
  // A direct route an older server left in the map stays there until its line is
  // edited: moved by any other write, it could go over a colleague's.
  const left = Object.entries((doc.lowerRouting ?? {}) as Plain).filter(([key]) => !isDerivedKey(key))
  if (left.length > 0) fields.lowerRouting = { ...(fields.lowerRouting as Plain | undefined), ...Object.fromEntries(left) }
  // The copies the first 3D edit of a diagram gives every line it did not touch
  // (`ensureFork3d`) draw what is drawn without them, and are no edit. Here for the
  // derived lines, below for the direct ones: written, they could win over the 3D
  // route a colleague gives the line.
  for (const [key, route] of Object.entries((fields.lowerRouting ?? {}) as Record<string, LowerConnectionRouting>)) {
    const was = held[key]
    if (!isDerivedKey(key) || !was || says3d(was) || !says3d(route)) continue
    const copied = reconcileIsNoop(routeHalf(forkLowerRouting3d(was), '3d'), routeHalf(route, '3d'), ROUTE)
    if (copied || mirrors2d(key, route)) fields.lowerRouting = { ...(fields.lowerRouting as Plain), [key]: routeHalf(route, '2d') }
  }
  reconcile(doc, fields, DIAGRAM_DOC_SCHEMA)
  for (const id of new Set([...Object.keys(held), ...Object.keys(wanted)])) {
    if (isDerivedKey(id)) continue
    const [was, next] = [held[id], wanted[id]]
    if (!was || !next) {
      putRoute(doc, id, next)
      continue
    }
    const same = (space: LowerRoutingSpace) => reconcileIsNoop(routeHalf(was, space), routeHalf(next, space), ROUTE)
    const flat = same('2d')
    const board = same('3d') || (Object.keys(routeHalf(was, '3d')).length === 0 && mirrors2d(id, next))
    if (!flat && !board) putRoute(doc, id, next)
    else if (!flat) putRoute(doc, id, { ...routeHalf(was, '3d'), ...routeHalf(next, '2d') }, '2d')
    else if (!board) putRoute(doc, id, next, '3d')
  }
}

/** Write the recorded edits `owed` of a diagram, `local` being the store's
 * diagram as a document. Those of direct routes go to their fields; the store,
 * and so the record, has every route in `lowerRouting`. */
export function applyOwedDiagramEdits(doc: Plain, owed: Owed | undefined, local: Plain): void {
  const routing = owed?.kind === 'node' ? owed.children.get('lowerRouting') : undefined
  if (owed?.kind !== 'node' || !routing) {
    applyOwed(doc, owed, local, DIAGRAM_DOC_SCHEMA)
    return
  }
  // The whole map given or taken away is every route of it.
  const edits: ReadonlyMap<string, Owed> = routing.kind === 'node'
    ? routing.children
    : new Map([doc, local].flatMap((from) => Object.keys((gatherRoutes(from).lowerRouting ?? {}) as Plain)).map((key) => [key, routing]))
  const derived = new Map<string, Owed>()
  for (const [key, edit] of edits) {
    if (isDerivedKey(key)) derived.set(key, edit)
    else applyOwedRoute(doc, key, edit, routeOf(local, key))
  }
  const rest = new Map(owed.children)
  if (routing.kind !== 'node') rest.set('lowerRouting', routing)
  else if (derived.size > 0 || edits.size === 0) rest.set('lowerRouting', { kind: 'node', children: derived })
  else rest.delete('lowerRouting')
  applyOwed(doc, { kind: 'node', children: rest }, local, DIAGRAM_DOC_SCHEMA)
}

function applyOwedRoute(doc: Plain, connectionId: string, edit: Owed, mine: object | undefined): void {
  if (!mine || edit.kind !== 'node') {
    putRoute(doc, connectionId, mine)
    return
  }
  const names = [...edit.children.keys()]
  const spaces = (['2d', '3d'] as const).filter((space) => names.some((name) => name.endsWith('3d') === (space === '3d')))
  const held = heldRoute(doc, connectionId)
  // An empty route was made here: nothing to say if there is one already.
  if (spaces.length === 0 && held) return
  if (spaces.length !== 1 || !held) putRoute(doc, connectionId, mine, spaces.length === 1 ? spaces[0] : undefined)
  // This store's copy of the half it did not edit may be older than the document's.
  else putRoute(doc, connectionId, { ...routeHalf(held, spaces[0] === '3d' ? '2d' : '3d'), ...routeHalf(mine, spaces[0]) }, spaces[0])
}
