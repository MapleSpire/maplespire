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

import type { Connection, LowerConnectionRouting, Position } from '../../types'
import { isDerivedKey } from '../automerge/routeFields'

/**
 * How a connection is ROUTED (bends, anchors, line shape, label place) is VIEW
 * state of one diagram, exactly like a shape's position, so it lives where
 * positions live: `Diagram.lowerRouting`, persisted in the DiagramDoc and merged
 * onto the connection when the diagram is drawn. The field keeps the name it was
 * persisted under when it held derived connections only; its key says which:
 * the endpoint pair of a derived (`kind: 'lower'`) connection, the `id` of a
 * direct one (`connectionRouteKey`). In the DiagramDoc the routes of direct ones
 * are fields of their own (`automerge/routeFields.ts`).
 *
 * DIRECT connections (since 2026-12-24). Their routing used to be written on the
 * shared Connection, so laying out one diagram re-routed the line on every other
 * diagram showing it, with bends that are world coordinates of the first. The
 * routing fields a Connection still carries are now only the FALLBACK of a
 * diagram that has no entry for it: documents written before that date draw as
 * they did, and nothing migrates them. An edit made on a diagram writes that
 * diagram's entry, starting from what was drawn, and never the connection.
 *
 * DERIVED connections. Their routing used to live on the lower Connection object, which nothing persists: the
 * bridge filters lowers out of every model write, and a projection that
 * replaces `connections` (any model-doc change, the server render) drops them,
 * after which `syncLowerConnections` derives fresh ones. Measured 2026-10-21 on
 * an isolated stack (PRET import, FSSystemContext, Auto-layout): the routing
 * Auto-layout wrote to the lowers was gone within ~2 s, so a reciprocal pair
 * (A→B and B→A, both lower) drew as one braided double line, and after a reload
 * every lower was unrouted.
 *
 * Why per DIAGRAM and not per lower: the lower object is shared by every diagram
 * that rolls an edge up onto the same pair (one object per pair, see
 * `deriveLowerConnections`), and those diagrams place the two endpoints at
 * different coordinates — waypoints are world coordinates. Giving each diagram
 * its own lower object instead would duplicate the pair in the model index the
 * Dependencies page aggregates (`lowerCount` per peer in modelReadCache.worker).
 */

/** The routing fields of the 2D canvas, in the order `applyDiagramLayout` writes them. */
export const LOWER_ROUTING_FIELDS_2D = [
  'waypoints', 'fromAnchor', 'toAnchor', 'lockedToAnchors', 'labelPosition', 'labelOffset', 'shape',
] as const satisfies readonly (keyof LowerConnectionRouting)[]

/** Their 3D-board twins (read rule everywhere: 3D value ?? 2D value). */
export const LOWER_ROUTING_FIELDS_3D = [
  'waypoints3d', 'fromAnchor3d', 'toAnchor3d', 'lockedToAnchors3d', 'labelPosition3d', 'labelOffset3d', 'shape3d',
] as const satisfies readonly (keyof LowerConnectionRouting)[]

export const LOWER_ROUTING_FIELDS = [...LOWER_ROUTING_FIELDS_2D, ...LOWER_ROUTING_FIELDS_3D] as const

export type LowerRoutingSpace = '2d' | '3d'

type RoutingField = (typeof LOWER_ROUTING_FIELDS)[number]

const ROUTING_FIELD_SET: ReadonlySet<string> = new Set<string>(LOWER_ROUTING_FIELDS)

export function lowerRoutingFields(space: LowerRoutingSpace): readonly RoutingField[] {
  return space === '3d' ? LOWER_ROUTING_FIELDS_3D : LOWER_ROUTING_FIELDS_2D
}

/** A lower's endpoint pair — the key of `Diagram.lowerRouting`. Same spelling as
 * the server render's `computeLowerConnections` and `diagramRenderLocal`. */
export function lowerPairKey(fromId: string, toId: string): string {
  return `${fromId}→${toId}`
}

export const LOWER_CONNECTION_ID_PREFIX = 'lower:'

/** The id of the lower for a pair. Deterministic, and the SAME id the server
 * render gives it (`lower:<from>→<to>`), so a lower keeps its id across every
 * re-derivation, a reload and both boot modes — a selection, a flow step or a
 * placement intent naming it still resolves after a projection re-minted it. */
export function lowerConnectionId(fromId: string, toId: string): string {
  return `${LOWER_CONNECTION_ID_PREFIX}${lowerPairKey(fromId, toId)}`
}

/** True for an id minted by `lowerConnectionId` (or the server render). Lets a
 * caller recognise a lower id whose object is not in the store, which is the
 * state a projection leaves `connectionIds` in until the roll-up runs. */
export function isLowerConnectionId(id: string): boolean {
  return id.startsWith(LOWER_CONNECTION_ID_PREFIX)
}

/** The key of `connection` in `Diagram.lowerRouting`. */
export function connectionRouteKey(connection: Pick<Connection, 'id' | 'kind' | 'fromId' | 'toId'>): string {
  return connection.kind === 'lower' ? lowerPairKey(connection.fromId, connection.toId) : connection.id
}

/** A lower named by an edit: its pair, its endpoints, and its object when the
 * store holds one. */
export interface LowerRef {
  pair: string
  fromId: string
  toId: string
  connection?: Connection
}

/**
 * id -> lower, for every id of `ids` that names a lower: one present in
 * `connections` with `kind: 'lower'`, or a `lower:` id with no object (a
 * projection dropped it and the roll-up has not re-minted it yet — the pair is
 * then its name, split at its first `→`). Ids of direct connections are absent.
 */
export function lowerRefsOf(connections: readonly Connection[], ids: Iterable<string>): Map<string, LowerRef> {
  const wanted = new Set(ids)
  const refs = new Map<string, LowerRef>()
  if (wanted.size === 0) return refs
  const present = new Set<string>()
  for (const connection of connections) {
    if (!wanted.has(connection.id)) continue
    present.add(connection.id)
    if (connection.kind !== 'lower') continue
    refs.set(connection.id, {
      pair: lowerPairKey(connection.fromId, connection.toId),
      fromId: connection.fromId,
      toId: connection.toId,
      connection,
    })
  }
  for (const id of wanted) {
    if (present.has(id) || !isLowerConnectionId(id)) continue
    const pair = id.slice(LOWER_CONNECTION_ID_PREFIX.length)
    const at = pair.indexOf('→')
    if (at < 0) continue
    refs.set(id, { pair, fromId: pair.slice(0, at), toId: pair.slice(at + 1) })
  }
  return refs
}

/** id -> pair of `lowerRefsOf`. */
export function lowerPairsOf(connections: readonly Connection[], ids: Iterable<string>): Map<string, string> {
  return new Map([...lowerRefsOf(connections, ids)].map(([id, ref]) => [id, ref.pair]))
}

function cloneValue(field: RoutingField, value: unknown): unknown {
  if (field === 'waypoints' || field === 'waypoints3d') {
    return (value as Position[]).map((point) => ({ x: point.x, y: point.y }))
  }
  return value
}

/** A fresh entry holding only the DEFINED routing fields of `source` (Automerge
 * rejects `undefined`, and a stored `undefined` would read as "set"). */
export function cleanLowerRouting(source: Partial<Record<string, unknown>> | undefined): LowerConnectionRouting {
  const out: Record<string, unknown> = {}
  if (!source) return out as LowerConnectionRouting
  for (const field of LOWER_ROUTING_FIELDS) {
    const value = source[field]
    if (value !== undefined) out[field] = cloneValue(field, value)
  }
  return out as LowerConnectionRouting
}

const isFiniteNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value)
const isPoint = (value: unknown): boolean =>
  typeof value === 'object' && value !== null
  && isFiniteNumber((value as Position).x) && isFiniteNumber((value as Position).y)

function validRoutingValue(field: RoutingField, value: unknown): boolean {
  switch (field) {
    case 'waypoints': case 'waypoints3d': return Array.isArray(value) && value.every(isPoint)
    case 'lockedToAnchors': case 'lockedToAnchors3d': return typeof value === 'boolean'
    case 'shape': case 'shape3d': return value === 'curved' || value === 'straight'
    default: return isFiniteNumber(value)
  }
}

/** The well-formed routing fields of an UNTRUSTED record (a pasted payload, an
 * imported file); a malformed one is dropped, the others are kept. */
export function validatedLowerRouting(source: unknown): LowerConnectionRouting {
  const out: Record<string, unknown> = {}
  if (typeof source !== 'object' || source === null) return out as LowerConnectionRouting
  for (const field of LOWER_ROUTING_FIELDS) {
    const value = (source as Record<string, unknown>)[field]
    if (value !== undefined && validRoutingValue(field, value)) out[field] = cloneValue(field, value)
  }
  return out as LowerConnectionRouting
}

/** Deep copy of a whole `lowerRouting` map (a DiagramDoc proxy must never be
 * aliased into another document). */
export function cloneLowerRoutingMap(
  routes: Record<string, LowerConnectionRouting> | undefined,
): Record<string, LowerConnectionRouting> | undefined {
  if (!routes) return undefined
  const out: Record<string, LowerConnectionRouting> = {}
  for (const [pair, entry] of Object.entries(routes)) out[pair] = cleanLowerRouting(entry)
  return out
}

/**
 * The connection as `routes`' diagram draws it. A connection with an entry has
 * its routing fields REPLACED by the entry — absolute, so a field the entry does
 * not hold is cleared and an anchor left on the shared object can never show
 * through. A connection without an entry is returned as the same reference:
 * it is drawn with the routing it carries itself.
 */
export function resolveConnectionRouting(
  connection: Connection,
  routes: Record<string, LowerConnectionRouting> | undefined,
): Connection {
  const entry = routes?.[connectionRouteKey(connection)]
  if (!entry) return connection
  // Same (object, entry) -> same result object, so a consumer that compares by
  // reference does not see a change on every sync where there is none.
  const cached = resolvedCache.get(connection)
  if (cached && cached.entry === entry) return cached.resolved
  const out = { ...connection } as Record<string, unknown>
  for (const field of LOWER_ROUTING_FIELDS) {
    const value = (entry as Record<string, unknown>)[field]
    if (value === undefined) delete out[field]
    else out[field] = value
  }
  const resolved = out as unknown as Connection
  resolvedCache.set(connection, { entry, resolved })
  return resolved
}

const resolvedCache = new WeakMap<Connection, { entry: LowerConnectionRouting; resolved: Connection }>()

/** Split a connection patch into the routing fields (any space) and the rest. */
export function splitRoutingPatch(data: Partial<Connection>): {
  routing: Partial<Record<RoutingField, unknown>>
  rest: Partial<Connection>
  hasRouting: boolean
} {
  const routing: Partial<Record<RoutingField, unknown>> = {}
  const rest: Record<string, unknown> = {}
  let hasRouting = false
  for (const [key, value] of Object.entries(data)) {
    if (ROUTING_FIELD_SET.has(key)) {
      routing[key as RoutingField] = value
      hasRouting = true
    } else {
      rest[key] = value
    }
  }
  return { routing, rest: rest as Partial<Connection>, hasRouting }
}

/** `Object.assign` semantics for a routing patch onto an entry, except that an
 * `undefined` value CLEARS the field. Returns a fresh entry. */
export function mergeLowerRouting(
  entry: LowerConnectionRouting | undefined,
  patch: Partial<Record<RoutingField, unknown>>,
): LowerConnectionRouting {
  const out = cleanLowerRouting(entry) as Record<string, unknown>
  for (const field of LOWER_ROUTING_FIELDS) {
    if (!(field in patch)) continue
    const value = patch[field]
    if (value === undefined) delete out[field]
    else out[field] = cloneValue(field, value)
  }
  return out as LowerConnectionRouting
}

/** The fields of one space only — what a placement record of that space holds.
 * ABSOLUTE: a field of the space absent here is cleared when it is applied. */
export function lowerRoutingForSpace(
  entry: LowerConnectionRouting | undefined,
  space: LowerRoutingSpace,
): LowerConnectionRouting {
  const out: Record<string, unknown> = {}
  if (!entry) return out as LowerConnectionRouting
  for (const field of lowerRoutingFields(space)) {
    const value = (entry as Record<string, unknown>)[field]
    if (value !== undefined) out[field] = cloneValue(field, value)
  }
  return out as LowerConnectionRouting
}

/** `entry` with the fields of `space` replaced by `routing` (absolute) and the
 * other space's fields untouched. Returns a fresh entry. */
export function withLowerRoutingForSpace(
  entry: LowerConnectionRouting | undefined,
  routing: LowerConnectionRouting,
  space: LowerRoutingSpace,
): LowerConnectionRouting {
  const out = cleanLowerRouting(entry) as Record<string, unknown>
  for (const field of lowerRoutingFields(space)) {
    const value = (routing as Record<string, unknown>)[field]
    if (value === undefined) delete out[field]
    else out[field] = cloneValue(field, value)
  }
  return out as LowerConnectionRouting
}

/** `entry` drawn on the 3D board as `shown` (a route in the 2D fields), its 2D
 * half untouched. A 3D field left out shows the 2D one, so the bends and the
 * anchor lock `shown` does not have are said (`[]`, `false`), as in
 * `applyLayoutRoutingPatch`. Returns a fresh entry. */
export function withRouteShownIn3d(entry: LowerConnectionRouting, shown: LowerConnectionRouting): LowerConnectionRouting {
  const out = withLowerRoutingForSpace(entry, {}, '3d') as Record<string, unknown>
  LOWER_ROUTING_FIELDS_2D.forEach((field, index) => {
    const none = field === 'waypoints' ? [] : field === 'lockedToAnchors' && out[field] !== undefined ? false : undefined
    const value = shown[field] ?? none
    if (value !== undefined) out[LOWER_ROUTING_FIELDS_3D[index]] = cloneValue(field, value)
  })
  return out as LowerConnectionRouting
}

/** The 3D fork of one entry (`ensureFork3d`'s connection copy, for a lower): an
 * entry with no 3D field yet gets its 2D values copied into the twins, so a
 * later 2D edit can no longer move it on the board. */
export function forkLowerRouting3d(entry: LowerConnectionRouting): LowerConnectionRouting {
  for (const field of LOWER_ROUTING_FIELDS_3D) {
    if ((entry as Record<string, unknown>)[field] !== undefined) return cleanLowerRouting(entry)
  }
  const out = cleanLowerRouting(entry) as Record<string, unknown>
  LOWER_ROUTING_FIELDS_2D.forEach((field, index) => {
    const value = out[field]
    if (value !== undefined) out[LOWER_ROUTING_FIELDS_3D[index]] = cloneValue(field, value)
  })
  return out as LowerConnectionRouting
}

/** What the 3D twin of the 2D field `index` holds in the copy made for the route
 * `key`. A direct line's says "no bends" (`[]`): left out, the next 2D bend shows
 * on the board. A derived one's does not, as before 2026-12-24. */
export function valueCopiedTo3d(key: string, entry: object, index: number): unknown {
  const field = LOWER_ROUTING_FIELDS_2D[index]
  return (entry as Record<string, unknown>)[field] ?? (field === 'waypoints' && !isDerivedKey(key) ? [] : undefined)
}

/** `forkLowerRouting3d` for the route `key`: see `valueCopiedTo3d`. */
export function forkRoute3d(key: string, entry: LowerConnectionRouting): LowerConnectionRouting {
  const out = forkLowerRouting3d(entry)
  if (!isDerivedKey(key) && !routingFieldsOf(entry, '3d')) out.waypoints3d ??= []
  return out
}

/** Does any line of a diagram have a route of its own on the 3D board? */
export function hasRoutes3d(routes: Record<string, LowerConnectionRouting> | undefined): boolean {
  return routes !== undefined && Object.values(routes).some((entry) => routingFieldsOf(entry, '3d'))
}

function routingFieldsOf(entry: LowerConnectionRouting | undefined, space: LowerRoutingSpace): boolean {
  return entry !== undefined
    && lowerRoutingFields(space).some((field) => (entry as Record<string, unknown>)[field] !== undefined)
}

/** True when the 3D fields of `entry`, the route `key`, say nothing its 2D ones do
 * not: there are none, or they are the copies `forkRoute3d` made. */
export function mirrors2d(key: string, entry: LowerConnectionRouting): boolean {
  return LOWER_ROUTING_FIELDS_3D.every((field, index) => {
    const value = (entry as Record<string, unknown>)[field]
    return value === undefined || JSON.stringify(value) === JSON.stringify(valueCopiedTo3d(key, entry, index))
  })
}

/** What an edit of a diagram's route starts from, and what it plans. */
export interface RouteEditBase {
  /** The entry to edit: the diagram's own, or what is drawn in its absence. */
  entry: LowerConnectionRouting
  /** For the record of the edit: does the OTHER space's half of the resulting
   * entry exist only because of this edit? See `PendingLowerRoutePlacement.other`. */
  carriesOther: boolean
}

/**
 * The entry an edit of `space` starts from on a diagram: its own (`stored`), or
 * — a first edit — the routing drawn until now, `drawnWithout` (the connection's
 * own fields), so that one edited field does not reset the others.
 *
 * The other space must not move because of the edit:
 *  - 3D, the diagram's board being `forked` (it has a `layouts3d`): an entry with
 *    no 3D half of its own mirrors 2D, so the 2D values go into it first, "no
 *    bends" included. Any other field the 2D half does not have (an anchor) has no
 *    such value: the board keeps following 2D for it;
 *  - 3D, the board not forked: the board mirrors 2D, and 3D fields found on the
 *    shared connection come from ANOTHER diagram's board, so they are dropped.
 *
 * A DERIVED line keeps the rule it had: its fields are separate in the document,
 * so an edit writes its own space alone. The copy of the other one would replace,
 * field by field, the route a colleague gives it there (QA lens, 2026-12-25).
 */
export function routeEditBase(
  key: string,
  stored: LowerConnectionRouting | undefined,
  drawnWithout: Partial<Record<string, unknown>> | undefined,
  space: LowerRoutingSpace,
  forked: boolean,
): RouteEditBase {
  if (isDerivedKey(key)) {
    const base = cleanLowerRouting(stored ?? drawnWithout)
    return { entry: space === '3d' && !forked ? forkLowerRouting3d(base) : base, carriesOther: false }
  }
  if (space === '3d') {
    return { entry: forkRoute3d(key, stored ?? cleanLowerRouting(drawnWithout)), carriesOther: stored === undefined }
  }
  if (!forked) {
    return { entry: stored ? cleanLowerRouting(stored) : withoutLowerRouting3d(cleanLowerRouting(drawnWithout)), carriesOther: false }
  }
  const source = stored ?? cleanLowerRouting(drawnWithout)
  return { entry: forkRoute3d(key, source), carriesOther: stored === undefined || mirrors2d(key, stored) }
}

/** The half of `entry` in the space `space` is not, when it holds any field. */
export function otherSpaceRouting(
  entry: LowerConnectionRouting,
  space: LowerRoutingSpace,
): LowerConnectionRouting | undefined {
  const other = space === '3d' ? '2d' : '3d'
  return routingFieldsOf(entry, other) ? lowerRoutingForSpace(entry, other) : undefined
}

/** `entry` with `other` (the routing of the space `space` is not) wherever the
 * entry holds no field of that space. Returns the same entry otherwise. */
export function withOtherSpaceRouting(
  entry: LowerConnectionRouting | undefined,
  other: LowerConnectionRouting | undefined,
  space: LowerRoutingSpace,
): LowerConnectionRouting | undefined {
  const otherSpace = space === '3d' ? '2d' : '3d'
  if (!other || routingFieldsOf(entry, otherSpace)) return entry
  return withLowerRoutingForSpace(entry, other, otherSpace)
}

/** Entry minus every 3D field ("Align 3D with 2D"). */
export function withoutLowerRouting3d(entry: LowerConnectionRouting): LowerConnectionRouting {
  const out = cleanLowerRouting(entry) as Record<string, unknown>
  for (const field of LOWER_ROUTING_FIELDS_3D) delete out[field]
  return out as LowerConnectionRouting
}

/** The per-connection patch Auto-layout produces (`ConnPatch` in src/lib/layout). */
export interface LayoutRoutingPatch {
  waypoints?: Position[]
  fromAnchor?: number
  toAnchor?: number
  lockedToAnchors?: boolean
  shape?: Connection['shape']
  labelPosition?: number
  labelOffset?: number
}

/**
 * Apply an Auto-layout patch to `target` IN PLACE — a connection draft or a
 * lower-routing entry, whose routing fields have the same names. The layout
 * OWNS the anchor state it scored: an end the patch leaves undefined is CLEARED,
 * never kept (a stale anchor surviving a re-layout gets re-locked onto the wrong
 * port). In 3D the result lands on the `*3d` twins, and clears use explicit
 * sentinels (`[]` / `false`) so they do not fall back to the 2D values. Mirrors
 * `applyPatch` in src/lib/layout/index.ts — keep the two in lockstep.
 */
export function applyLayoutRoutingPatch(
  target: LowerConnectionRouting,
  p: LayoutRoutingPatch,
  use3d: boolean,
): void {
  if (use3d) {
    target.waypoints3d = p.waypoints && p.waypoints.length ? p.waypoints : []
    if (p.lockedToAnchors && (p.fromAnchor !== undefined || p.toAnchor !== undefined)) {
      target.lockedToAnchors3d = true
      if (p.fromAnchor !== undefined) target.fromAnchor3d = p.fromAnchor
      else delete target.fromAnchor3d
      if (p.toAnchor !== undefined) target.toAnchor3d = p.toAnchor
      else delete target.toAnchor3d
    } else {
      target.lockedToAnchors3d = false
      delete target.fromAnchor3d
      delete target.toAnchor3d
    }
    if (p.shape) target.shape3d = p.shape
    if (p.labelPosition !== undefined) target.labelPosition3d = p.labelPosition
    if (p.labelOffset !== undefined) target.labelOffset3d = p.labelOffset
    return
  }
  if (p.waypoints && p.waypoints.length) target.waypoints = p.waypoints
  else delete target.waypoints
  if (p.lockedToAnchors && (p.fromAnchor !== undefined || p.toAnchor !== undefined)) {
    target.lockedToAnchors = true
    if (p.fromAnchor !== undefined) target.fromAnchor = p.fromAnchor
    else delete target.fromAnchor
    if (p.toAnchor !== undefined) target.toAnchor = p.toAnchor
    else delete target.toAnchor
  } else {
    target.lockedToAnchors = false
    delete target.fromAnchor
    delete target.toAnchor
  }
  if (p.shape) target.shape = p.shape
  if (p.labelPosition !== undefined) target.labelPosition = p.labelPosition
  if (p.labelOffset !== undefined) target.labelOffset = p.labelOffset
}
