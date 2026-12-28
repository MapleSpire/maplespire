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
 * what THIS session changed in a diagram's DiagramDoc
 * fields, down to the leaf, so the write pass expresses those changes and
 * nothing else.
 *
 * flushWrite's step 3 used to reconcile the open DiagramDoc to the store's
 * whole copy of it (`diagramToDiagramDoc`). Under boot-from-server the store
 * is not a live projection of that document (a remote change schedules a
 * server refresh that waits for 2.5 s without a local edit), so every field a
 * colleague had changed since the last projection was written back: her
 * comment, flow, layout, view setting, reply… deleted or reverted; and a
 * composition list this session edited was written whole, erasing her
 * concurrent addition (`bridgeDocFields.test.ts`, 12 of 12 red before this rule,
 * ordinary and summary workspaces alike).
 *
 * Fed by `onStoreChange` with LOCAL changes only (projections run under
 * `withRemote`). A change is recorded as a tree of what moved:
 *  - a plain object (a struct, an id-keyed map — layouts, comments, flows)
 *    recurses per key; a key that appears or disappears is a leaf;
 *  - a composition list (the root's `objectIds`, `connectionIds`,
 *    `groupIds`) records MEMBERSHIP: the ids this session added or removed;
 *  - a list whose elements all carry a unique `id` (replies, flow steps)
 *    recurses per element id, and notes when this session reordered it —
 *    except a list ordered by KEY (flow steps: its element schema
 *    declares `orderKey`), whose list order is never written: a move there
 *    is the moved step's key, a leaf like any field;
 *  - an ATOMIC struct (a layout box, the decor pick —
 *    `ATOMIC_STRUCT_PATHS`) is a leaf, written whole;
 *  - anything else (a scalar, a waypoint list) is a leaf: written whole.
 *
 * `applyOwed` writes a recorded tree into a document draft: a leaf takes the
 * store's current value (minimal ops, `reconcileKey`), membership adds and
 * removes only the recorded ids, an id-keyed element absent from the document
 * is inserted after its predecessor, and every place this session did not
 * touch keeps the document's value. Records are immutable and every note
 * makes new nodes, so a write that read a record can retire exactly what it
 * wrote (`settle`) and keep what was noted meanwhile. Pure: no Automerge
 * import, no store.
 */

import { clonePlain, isAtomicSchema, reconcileKey, schemaOfKey, type ReconcileSchema } from './reconcile'
import { DIAGRAM_DOC_SCHEMA } from './knownKeys'
import { isValidOrderKey } from '../flows/stepOrder'
import { LOWER_ROUTING_FIELDS_3D, valueCopiedTo3d } from '../diagrams/lowerRouting'

/** One member's recorded presence; a fresh object per note (see `settle`). */
export interface MemberMark { readonly present: boolean }

export type Owed =
  | { readonly kind: 'leaf' }
  | { readonly kind: 'node'; readonly children: ReadonlyMap<string, Owed> }
  | { readonly kind: 'members'; readonly present: ReadonlyMap<string, MemberMark> }
  /** `reorder`: 0, or the note that reordered (a fresh number per note). */
  | { readonly kind: 'keyed'; readonly children: ReadonlyMap<string, Owed>; readonly reorder: number }

/** The DiagramDoc's (and registry meta's) lists of member ids. */
export const MEMBERSHIP_FIELDS: ReadonlySet<string> = new Set(['objectIds', 'connectionIds', 'groupIds'])

type Plain = Record<string, unknown>

let noteSeq = 0
const leaf = (): Owed => ({ kind: 'leaf' })

function isPlainObject(value: unknown): value is Plain {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function idOf(value: unknown): string | undefined {
  if (!isPlainObject(value)) return undefined
  const id = value.id
  return typeof id === 'string' && id.length > 0 ? id : undefined
}

/** Every element an object with a unique, non-empty string id; else null. */
function keyedIds(list: readonly unknown[]): string[] | null {
  const ids: string[] = []
  for (const item of list) {
    const id = idOf(item)
    if (id === undefined) return null
    ids.push(id)
  }
  return new Set(ids).size === ids.length ? ids : null
}

/** Step order key: a list whose element schema declares `orderKey` (flow steps): its
 * order is the elements' keys, never their list positions. */
export function isKeyOrderedList(schema: ReconcileSchema | undefined): boolean {
  return schema?.kind === 'list' && schema.element.kind === 'struct' && Object.hasOwn(schema.element.fields, 'orderKey')
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
    return a.every((item, index) => deepEqual(item, b[index]))
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const keys = Object.keys(a).filter((key) => a[key] !== undefined)
    if (keys.length !== Object.keys(b).filter((key) => b[key] !== undefined).length) return false
    return keys.every((key) => b[key] !== undefined && deepEqual(a[key], b[key]))
  }
  return false
}

/** The membership change from `previous` to `next`: each id's final presence. */
export function diffMembers(previous: readonly unknown[], next: readonly unknown[]): Map<string, MemberMark> {
  const before = new Set(previous.map(String))
  const after = new Set(next.map(String))
  const present = new Map<string, MemberMark>()
  for (const id of after) if (!before.has(id)) present.set(id, { present: true })
  for (const id of before) if (!after.has(id)) present.set(id, { present: false })
  return present
}

/** What changed from `previous` to `next` (null: nothing). `members` marks a
 * membership list. Recursion stops at every reference both sides share. */
export function diffValue(previous: unknown, next: unknown, members = false, schema?: ReconcileSchema): Owed | null {
  if (previous === next) return null
  // Atomic structs: an atomic struct (a layout box, the decor pick) is one value.
  if (isAtomicSchema(schema)) return deepEqual(previous, next) ? null : leaf()
  if (members && Array.isArray(previous) && Array.isArray(next)) {
    const present = diffMembers(previous, next)
    return present.size > 0 ? { kind: 'members', present } : null
  }
  if (isPlainObject(previous) && isPlainObject(next)) return diffObject(previous, next, false, schema)
  if (Array.isArray(previous) && Array.isArray(next)) {
    const before = keyedIds(previous)
    const after = keyedIds(next)
    if (before && after && (before.length > 0 || after.length > 0)) {
      const byIdBefore = new Map(previous.map((item) => [idOf(item)!, item]))
      const byIdAfter = new Map(next.map((item) => [idOf(item)!, item]))
      const children = new Map<string, Owed>()
      for (const id of new Set([...before, ...after])) {
        const a = byIdBefore.get(id)
        const b = byIdAfter.get(id)
        if (a === undefined || b === undefined) {
          children.set(id, leaf())
          continue
        }
        const child = diffValue(a, b, false, schema && schemaOfKey(schema))
        if (child) children.set(id, child)
      }
      const common = before.filter((id) => byIdAfter.has(id))
      const commonAfter = after.filter((id) => byIdBefore.has(id))
      // Step order key: a list ordered by key (its elements declare `orderKey`) never
      // has its list order written — a move is a key change, recorded above.
      const reorder = !isKeyOrderedList(schema) && common.some((id, index) => id !== commonAfter[index]) ? ++noteSeq : 0
      return children.size > 0 || reorder ? { kind: 'keyed', children, reorder } : null
    }
  }
  return deepEqual(previous, next) ? null : leaf()
}

/** `entriesPerField`: the map being diffed is `lowerRouting`, whose entries
 * hold two independent field groups (the 2D route and its 3D twin, each
 * written by its own space's editor and placement record): an entry this
 * store did not hold is recorded field by field, so his first 3D route of a
 * pair does not clear her 2D route of it. */
function diffObject(previous: Plain, next: Plain, root: boolean, schema?: ReconcileSchema, entriesPerField = false): Owed | null {
  const children = new Map<string, Owed>()
  // The first 3D edit forks the diagram (`ensureFork3d`): the 3D layer and
  // every lower route's 3D fields are created as copies of the 2D ones.
  const forking = root && previous.layouts3d === undefined && isPlainObject(next.layouts3d)
  for (const key of new Set([...Object.keys(previous), ...Object.keys(next)])) {
    const a = previous[key]
    let b = next[key]
    if (a === b) continue
    const childSchema = schema && schemaOfKey(schema, key)
    const routing = root && key === 'lowerRouting'
    if (a === undefined && isPlainObject(b) && entriesPerField) {
      children.set(key, diffObject({}, b, false, childSchema) ?? { kind: 'node', children: new Map() })
      continue
    }
    if (a === undefined && isPlainObject(b) && childSchema?.kind === 'map') {
      // An id-keyed MAP this store did not hold and now does (the
      // first lower route, the first 3D move): what it put IN it, key by key —
      // the document may already hold that map with a colleague's entries.
      // An empty node creates it where the document lacks it (`applyOwedAt`)
      // and never empties one it holds. A struct (a decor pick) is one value,
      // written whole as before.
      const created = diffObject({}, forking && key === 'layouts3d' ? withoutForkCopies(b, previous, next) : b, false, childSchema, routing)
      children.set(key, created ?? { kind: 'node', children: new Map() })
      continue
    }
    if (a === undefined || b === undefined) {
      children.set(key, leaf())
      continue
    }
    if (forking && routing && isPlainObject(a) && isPlainObject(b)) b = withoutRoutingForkCopies(a, b)
    const child = routing && isPlainObject(a) && isPlainObject(b)
      ? diffObject(a, b, false, childSchema, true)
      : diffValue(a, b, root && MEMBERSHIP_FIELDS.has(key), childSchema)
    if (child) children.set(key, child)
  }
  return children.size > 0 ? { kind: 'node', children } : null
}

/**
 * The 3D routing fields the fork just copied from their 2D twins on each
 * lower route (`forkLowerRouting3d`): a field the entry did not hold and now
 * holds with its 2D twin's value is not an edit — the read rule ("3D value ??
 * 2D value", `LOWER_ROUTING_FIELDS_3D`) draws the same route without it, and
 * writing it would put the 2D copy over a colleague's 3D route.
 * Removed from `next` for the diff only; the write reads the store.
 */
function withoutRoutingForkCopies(previous: Plain, next: Plain): Plain {
  const out: Plain = { ...next }
  for (const [pair, entry] of Object.entries(next)) {
    const before = previous[pair]
    if (!isPlainObject(entry) || !isPlainObject(before)) continue
    let trimmed: Plain | null = null
    LOWER_ROUTING_FIELDS_3D.forEach((field, index) => {
      if (before[field] !== undefined || entry[field] === undefined) return
      if (!deepEqual(entry[field], valueCopiedTo3d(pair, entry, index))) return
      trimmed ??= { ...entry }
      delete trimmed[field]
    })
    if (trimmed) out[pair] = trimmed
  }
  return out
}

/**
 * The entries of a 3D layer this store just created (`ensureFork3d` copies
 * every 2D layout into it at the first 3D edit) that are not edits: an entry
 * equal to the diagram's 2D layout of the same id. The read rule makes them
 * the same picture either way — a shape the 3D layer lacks is drawn at its 2D
 * placement (`Diagram.layouts3d`: "3D value ?? 2D value") — so leaving them
 * out loses nothing of this session's, and writing them would put the 2D
 * copy over a colleague who forked first and placed the shape in 3D.
 * The entry this session actually moved in 3D differs from its
 * 2D one and is kept.
 */
function withoutForkCopies(layer: Plain, previous: Plain, next: Plain): Plain {
  const flat = [previous.layouts, next.layouts].filter(isPlainObject)
  const out: Plain = {}
  for (const [id, entry] of Object.entries(layer)) {
    if (flat.some((layouts) => deepEqual(layouts[id], entry))) continue
    out[id] = entry
  }
  return out
}

/** `diffValue` of two DiagramDoc-shaped values (a meta or a document): the
 * root's composition lists are membership lists. */
export function diffDiagramDoc(previous: Plain, next: Plain): Owed | null {
  return diffObject(previous, next, true, DIAGRAM_DOC_SCHEMA)
}

/** Two recorded changes of the same place, `later` noted after `earlier`.
 * Always a new node where they meet (see `settle`). */
export function mergeOwed(earlier: Owed | undefined, later: Owed): Owed {
  if (!earlier) return later
  if (earlier.kind === 'leaf' || later.kind === 'leaf') return later.kind === 'leaf' ? later : leaf()
  if (earlier.kind === 'members' && later.kind === 'members') {
    const present = new Map(earlier.present)
    for (const [id, mark] of later.present) present.set(id, mark)
    return { kind: 'members', present }
  }
  if (earlier.kind === 'node' && later.kind === 'node') {
    return { kind: 'node', children: mergeChildren(earlier.children, later.children) }
  }
  if (earlier.kind === 'keyed' && later.kind === 'keyed') {
    return {
      kind: 'keyed',
      children: mergeChildren(earlier.children, later.children),
      reorder: later.reorder || earlier.reorder,
    }
  }
  return leaf()
}

function mergeChildren(earlier: ReadonlyMap<string, Owed>, later: ReadonlyMap<string, Owed>): Map<string, Owed> {
  const children = new Map(earlier)
  for (const [key, child] of later) children.set(key, mergeOwed(children.get(key), child))
  return children
}

/** What `now` records beyond `written`, an earlier record of the same place
 * that a write expressed. Records are immutable and every note makes new
 * nodes along its path, so a child `now` shares with `written` was expressed;
 * a different one was noted after the write and stays. */
export function subtractOwed(now: Owed, written: Owed | undefined): Owed | undefined {
  if (!written) return now
  if (now === written) return undefined
  if (now.kind === 'node' && written.kind === 'node') {
    const children = subtractChildren(now.children, written.children)
    return children.size > 0 ? { kind: 'node', children } : undefined
  }
  if (now.kind === 'keyed' && written.kind === 'keyed') {
    const children = subtractChildren(now.children, written.children)
    const reorder = now.reorder !== written.reorder ? now.reorder : 0
    return children.size > 0 || reorder ? { kind: 'keyed', children, reorder } : undefined
  }
  if (now.kind === 'members' && written.kind === 'members') {
    const present = new Map<string, MemberMark>()
    for (const [id, mark] of now.present) if (written.present.get(id) !== mark) present.set(id, mark)
    return present.size > 0 ? { kind: 'members', present } : undefined
  }
  return now
}

function subtractChildren(now: ReadonlyMap<string, Owed>, written: ReadonlyMap<string, Owed>): Map<string, Owed> {
  const children = new Map<string, Owed>()
  for (const [key, child] of now) {
    const rest = subtractOwed(child, written.get(key))
    if (rest) children.set(key, rest)
  }
  return children
}

/**
 * Write `owed` at `container[key]`: `local` is the store's current value at
 * that place, `schema` the schema of that value. A container the document
 * lacks (or holds as another kind) takes the local value whole — the only
 * way to express it.
 */
export function applyOwedAt(
  container: Plain | unknown[],
  key: string | number,
  owed: Owed,
  local: unknown,
  schema: ReconcileSchema,
): void {
  const box = container as Plain
  const slot = key as string
  const current = box[slot]
  // Atomic structs: an atomic struct is written whole whatever was recorded inside it.
  if (owed.kind === 'leaf' || local === undefined || isAtomicSchema(schema)) {
    reconcileKey(box, slot, local, schema)
    return
  }
  if (owed.kind === 'node') {
    if (!isPlainObject(current) || !isPlainObject(local)) {
      reconcileKey(box, slot, local, schema)
      return
    }
    for (const [child, childOwed] of owed.children) {
      applyOwedAt(current, child, childOwed, local[child], schemaOfKey(schema, child))
    }
    return
  }
  if (!Array.isArray(current) || !Array.isArray(local)) {
    reconcileKey(box, slot, local, schema)
    return
  }
  if (owed.kind === 'members') applyMembers(current, owed.present)
  else applyKeyed(current, isKeyOrderedList(schema) ? { ...owed, reorder: 0 } : owed, local, schemaOfKey(schema))
}

/** Add each id recorded present (once), remove every copy of each id recorded
 * absent; a duplicate of a recorded id is collapsed. Nothing else moves. */
export function applyMembers(list: unknown[], present: ReadonlyMap<string, MemberMark>): void {
  const seen = new Set<string>()
  for (let index = 0; index < list.length;) {
    const id = String(list[index])
    const mark = present.get(id)
    if (mark && (!mark.present || seen.has(id))) {
      list.splice(index, 1)
      continue
    }
    seen.add(id)
    index += 1
  }
  for (const [id, mark] of present) if (mark.present && !seen.has(id)) list.push(id)
}

/** The membership change applied to a plain copy of `list`. */
export function withMembers(list: readonly string[], present: ReadonlyMap<string, MemberMark> | undefined): string[] {
  const out = [...list]
  if (present) applyMembers(out, present)
  return out
}

function indexOfId(list: readonly unknown[], id: string): number {
  for (let index = 0; index < list.length; index += 1) if (idOf(list[index]) === id) return index
  return -1
}

/** The two key fields of a flow step (`ownOrderKey`). */
const STEP_KEY_FIELDS: ReadonlySet<string> = new Set(['orderKey', 'implicitKey'])

/**
 * Step order key: no action of this build REMOVES a step's key — a
 * removal can only come from a whole-list replacement of an older value
 * (`updateFlow({ steps })`, a store that never held the key): it never
 * deletes the document's valid key, which may be a colleague's move.
 */
function withoutKeyRemoval(owed: Owed, local: unknown, current: unknown): Owed {
  if (owed.kind !== 'node' || !isPlainObject(local) || !isPlainObject(current)) return owed
  let children: Map<string, Owed> | null = null
  for (const field of STEP_KEY_FIELDS) {
    if (!owed.children.has(field) || isValidOrderKey(local[field]) || !isValidOrderKey(current[field])) continue
    children ??= new Map(owed.children)
    children.delete(field)
  }
  return children ? { kind: 'node', children } : owed
}

function applyKeyed(list: unknown[], owed: Extract<Owed, { kind: 'keyed' }>, local: readonly unknown[], element: ReconcileSchema): void {
  const localIds = local.map(idOf)
  for (const [id, childOwed] of owed.children) {
    const at = indexOfId(list, id)
    const localAt = localIds.indexOf(id)
    if (localAt < 0) {
      if (at >= 0) list.splice(at, 1)
      continue
    }
    if (at >= 0) {
      applyOwedAt(list, at, withoutKeyRemoval(childOwed, local[localAt], list[at]), local[localAt], element)
      continue
    }
    // Step order key: a step deleted there whose only change here is its
    // order key (a move, or the key a migration or a pin wrote) is not an
    // edit of its content — it is not brought back.
    if (childOwed.kind === 'node' && [...childOwed.children.keys()].every((key) => STEP_KEY_FIELDS.has(key))) continue
    // A local element the document lacks (added here — or deleted there
    // meanwhile and edited here, the newer edit): after the nearest element
    // that precedes it here and is in the document, else before the nearest
    // one that follows it, else last.
    let insertAt = list.length
    let placed = false
    for (let before = localAt - 1; before >= 0 && !placed; before -= 1) {
      const found = indexOfId(list, localIds[before]!)
      if (found >= 0) {
        insertAt = found + 1
        placed = true
      }
    }
    for (let after = localAt + 1; after < localIds.length && !placed; after += 1) {
      const found = indexOfId(list, localIds[after]!)
      if (found >= 0) {
        insertAt = found
        placed = true
      }
    }
    list.splice(insertAt, 0, clonePlain(local[localAt]))
  }
  if (owed.reorder) reorderKeyed(list, localIds.filter((id): id is string => id !== undefined))
}

/** This session's order for the elements it holds; an element only the
 * document holds (a colleague's) stays right after the element it follows in
 * the document. A move is a delete + insert of a copy (Automerge has no move
 * op). */
function reorderKeyed(list: unknown[], localOrder: readonly string[]): void {
  const docIds = list.map(idOf) as string[]
  const known = new Set(localOrder)
  const desired: string[] = localOrder.filter((id) => docIds.includes(id))
  for (let index = 0; index < docIds.length; index += 1) {
    const id = docIds[index]
    if (known.has(id)) continue
    const predecessor = index > 0 ? docIds[index - 1] : undefined
    desired.splice(predecessor === undefined ? 0 : desired.indexOf(predecessor) + 1, 0, id)
  }
  for (let target = 0; target < desired.length; target += 1) {
    const from = indexOfId(list, desired[target])
    if (from === target || from < 0) continue
    const moved = clonePlain(list[from])
    list.splice(from, 1)
    list.splice(target, 0, moved)
  }
}

/** The root tree without the fields `except`. */
export function withoutFields(owed: Owed | undefined, except: ReadonlySet<string>): Owed | undefined {
  if (!owed || owed.kind !== 'node') return owed
  const children = new Map([...owed.children].filter(([key]) => !except.has(key)))
  return children.size > 0 ? { kind: 'node', children } : undefined
}

/** The root tree restricted to the fields `only`. */
export function onlyFields(owed: Owed | undefined, only: ReadonlySet<string>): Owed | undefined {
  if (!owed || owed.kind !== 'node') return undefined
  const children = new Map([...owed.children].filter(([key]) => only.has(key)))
  return children.size > 0 ? { kind: 'node', children } : undefined
}

/** The root tree restricted to the marks of these member gestures and to the
 * places of their members. These are the recorded nodes: a later gesture or
 * move has its own, which `settle` keeps. */
export function onlyMemberMarks(
  owed: Owed | undefined, gestures: ReadonlyArray<{ readonly list: string; readonly id: string; readonly present: boolean }>,
): Owed | undefined {
  if (!owed || owed.kind !== 'node') return undefined
  const children = new Map<string, Owed>()
  for (const list of MEMBERSHIP_FIELDS) {
    const members = owed.children.get(list)
    if (members?.kind !== 'members') continue
    const present = new Map([...members.present].filter(([id, mark]) => gestures.some(
      (gesture) => gesture.list === list && gesture.id === id && gesture.present === mark.present)))
    if (present.size > 0) children.set(list, { kind: 'members', present })
  }
  const placed = new Set([...children].flatMap(([list, marks]) => (
    list !== 'connectionIds' && marks.kind === 'members' ? [...marks.present.keys()] : [])))
  for (const layer of ['layouts', 'layouts3d']) {
    const places = owed.children.get(layer)
    if (places?.kind !== 'node') continue
    const theirs = new Map([...places.children].filter(([id]) => placed.has(id)))
    if (theirs.size > 0) children.set(layer, { kind: 'node', children: theirs })
  }
  return children.size > 0 ? { kind: 'node', children } : undefined
}

/** True when the root tree records field `field`. */
export function owesField(owed: Owed | undefined, field: string): boolean {
  return owed?.kind === 'node' && owed.children.has(field)
}

/**
 * The DiagramDoc fields a projection does not take from this record: the
 * comment, flow, placement and member journals carry them, under
 * boot-from-server only (with it off nothing does: a known loss,
 * measured), and the store never writes
 * checkpoints. Every OTHER field is a diagram setting: the theme, the
 * decor, the name, the scopes, and any field added later.
 */
export const PROJECTION_CARRIED_FIELDS: ReadonlySet<string> = new Set([
  'objectIds', 'connectionIds', 'groupIds', 'layouts', 'layouts3d', 'lowerRouting',
  'comments', 'flows', 'checkpoints',
])

/**
 * `projected` (a diagram rebuilt from the documents) with the recorded changes
 * `owed` laid over it, their values taken from `resident`, the store's copy
 * the projection is about to replace. Same rules as the write (`applyOwed`),
 * so the screen shows what the write will save: a field this session did not
 * change keeps the projected value. `projected` itself when nothing differs.
 */
export function withOwedFields<T extends object>(projected: T, owed: Owed | undefined, resident: T): T {
  if (!owed || owed.kind !== 'node') return projected
  const source = projected as unknown as Plain
  const local = resident as unknown as Plain
  let next: Plain | null = null
  for (const [key, child] of owed.children) {
    if (deepEqual(source[key], local[key])) continue
    next ??= { ...source }
    if (next[key] !== undefined) next[key] = clonePlain(next[key])
    applyOwedAt(next, key, child, local[key], schemaOfKey(DIAGRAM_DOC_SCHEMA, key))
  }
  return (next ?? projected) as unknown as T
}

/** Write the root tree `owed` into a document draft, `local` being the
 * store's DiagramDoc-shaped value. */
export function applyOwed(draft: Plain, owed: Owed | undefined, local: Plain, schema: ReconcileSchema): void {
  if (!owed) return
  if (owed.kind !== 'node') {
    reconcileKey({ root: draft }, 'root', local, schema)
    return
  }
  for (const [key, child] of owed.children) {
    applyOwedAt(draft, key, child, local[key], schemaOfKey(schema, key))
  }
}

/**
 * The per-diagram record. `note` adds a local change; a write reads
 * `owedFor`, and once its change succeeded `settle`s exactly what it read.
 */
export class LocalDocEdits {
  private readonly owed = new Map<string, Owed>()

  note(diagramId: string, change: Owed | null): void {
    if (!change) return
    this.owed.set(diagramId, mergeOwed(this.owed.get(diagramId), change))
  }

  owedFor(diagramId: string): Owed | undefined {
    return this.owed.get(diagramId)
  }

  /** A write expressed `written` (a record read before it); what was noted
   * since stays owed. */
  settle(diagramId: string, written: Owed | undefined): void {
    const now = this.owed.get(diagramId)
    if (!now || !written) return
    const rest = subtractOwed(now, written)
    if (rest) this.owed.set(diagramId, rest)
    else this.owed.delete(diagramId)
  }

  forget(diagramId: string): void {
    this.owed.delete(diagramId)
  }

  /** Keep only the record of `diagramId` (the diagram a document is being
   * attached for): nothing writes the others, and a record kept past its
   * diagram's close would write a later projection's values over a
   * colleague's newer ones at its next open. */
  retainOnly(diagramId: string | null): void {
    for (const id of [...this.owed.keys()]) if (id !== diagramId) this.owed.delete(id)
  }

  /** Every record but `diagramId`'s keeps only the fields `kept`. */
  keepOnlyFieldsExcept(diagramId: string | null, kept: ReadonlySet<string>): void {
    for (const [id, owed] of [...this.owed]) {
      if (id === diagramId) continue
      const rest = onlyFields(owed, kept)
      if (rest) this.owed.set(id, rest)
      else this.owed.delete(id)
    }
  }

  get size(): number {
    return this.owed.size
  }

  reset(): void {
    this.owed.clear()
  }
}

/**
 * The three-way merge of one entity for a replay of the crash journal: what
 * the user changed from `baseline` to `snapshot`, applied onto `current` (the
 * document's value) with the write pass's rules — a colleague's change to
 * another field, key, member or element of a list both edited is kept. No
 * baseline (a creation): the snapshot over `current`, as before.
 */
export function mergeEntityThreeWay<T extends Plain>(snapshot: T, baseline: Plain | undefined, current: T): T {
  if (!baseline) return { ...current, ...snapshot }
  const merged = clonePlain(current) as Plain
  const owed = diffValue(baseline, snapshot)
  if (!owed) return merged as T
  const holder: Plain = { value: merged }
  applyOwedAt(holder, 'value', owed, snapshot, { kind: 'exact' })
  return holder.value as T
}
