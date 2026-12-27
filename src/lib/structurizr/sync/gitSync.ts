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
 * What the Git sync decides, without any network, database or document: which
 * item of the DSL is which item of MapleSpire, which fields moved on each side,
 * and what to write where.
 *
 * Each followed field keeps TWO last common values, one as Git writes it and one
 * as MapleSpire holds it (`BaseItem.git`, `BaseItem.app`). A side has changed
 * when it differs from its own value. The import is not an identity ("React 18"
 * becomes a name and a version), and a single value would read that as a change.
 */

import type { C4Object, Connection, Tag, TagSnapshot, TechnologyUsage } from '../../../types'
import { objectDetailedDescription, objectShortDescription } from '../../objectDescription'
import { objectLink, objectLinkUrl } from '../../objectLinks'
import { orderedTechnologyUsages, seededTechnologyUsages } from '../../technologyUsage'
import { parseTechnologies } from '../conventions'
import { applyDslEdits, splitTags, type DslEdit, type RefusedEdit } from '../cst/edit'
import type { DslSource } from '../cst/source'
import { parseWorkspaceJson } from '../json/parse'
import { mapWorkspace } from '../json/mapWorkspace'
import { ENVIRONMENT_PROPERTY, LINKED_CONNECTION_PROPERTY, LINKED_RELATIONSHIP_PROPERTY, SOURCE_ID_PROPERTY, SOURCE_INSTANCE_OF_PROPERTY } from '../json/provenance'
import type { SzElement, SzRelationship } from '../json/types'
import { technologyStringOf } from '../maplespireFacts'
import { importedTag } from '../mapper'
import type { ElementKind } from '../types'
import { locateItems, markWorkspace } from './locate'
import { buildSyncModel, ID_PROPERTY, type DoubtfulId, type LeftOut, type SyncProblem } from './syncModel'

export type SyncKind = ElementKind | 'relationship'
export type SyncField = 'name' | 'description' | 'technology' | 'tags' | 'url'
/** An absent field is an empty one. */
export type SyncText = Partial<Record<SyncField, string>>

const FIELDS: Record<SyncKind, readonly SyncField[]> = {
  person: ['name', 'description', 'tags', 'url'],
  softwareSystem: ['name', 'description', 'tags', 'url'],
  container: ['name', 'description', 'technology', 'tags', 'url'],
  component: ['name', 'description', 'technology', 'tags', 'url'],
  relationship: ['description', 'technology', 'tags'],
}
const KIND_OF_TYPE: Record<C4Object['type'], ElementKind> = {
  actor: 'person', system: 'softwareSystem', app: 'container', store: 'container', component: 'component',
}

interface Place {
  kind: SyncKind
  /** MapleSpire ids. */
  parentId?: string
  sourceId?: string
  targetId?: string
}

export interface BaseItem extends Place {
  /** Its MapleSpire id is written in the DSL. */
  stamped: boolean
  /** The id written in the DSL, when another link gave it: the repository keeps it. */
  alias?: string
  git: SyncText
  app: SyncText
  /** Fields that differed when the two sides were first put together: neither value is the older one. */
  open?: SyncField[]
  /** What MapleSpire last sent to Git: when it arrives there, it is not a change of Git. */
  sent?: SyncText
  /** Its name in Git while the user has not settled it: what recognised it is not asked again. */
  metAs?: string
}
/** By MapleSpire id. */
export type SyncBase = Record<string, BaseItem>

/** The model of MapleSpire, as `materializeFullModel` gives it. */
export interface AppModel {
  objects: Record<string, C4Object>
  connections: Record<string, Connection>
  tagSnapshots: Record<string, TagSnapshot>
}

/** A user's answer. `seen` is what the question showed: a stale answer is not applied. */
export interface Decision {
  choice: string
  seen?: { git?: string; app?: string }
}
export type Decisions = Record<string, Decision>

// ── The two sides, as text ───────────────────────────────────────────────────

export function sameText(field: SyncField, left = '', right = ''): boolean {
  // Lists: their order says nothing, and a model imported before it was kept has none.
  if (field === 'tags' || field === 'technology') {
    // MapleSpire has one tag for "API" and "Api", spelled as the first file that brought it.
    const [a, b] = [left, right].map((list) => new Set(splitTags(field === 'tags' ? list.toLowerCase() : list)))
    return a.size === b.size && [...a].every((tag) => b.has(tag))
  }
  return left.replace(/\r\n?/g, '\n').trim() === right.replace(/\r\n?/g, '\n').trim()
}

/** What an item is called: a relationship without a description shows its technology. */
const nameOf = (kind: SyncKind, { name, description, technology }: SyncText): string => (kind === 'relationship' ? description || technology : name) || ''

/** The fields that two items, now found to be one, give differently. */
const differing = (kind: SyncKind, git: SyncText, app: SyncText): SyncField[] => FIELDS[kind].filter((field) => !sameText(field, git[field], app[field])
  && !(kind === 'relationship' && field === 'description' && !git.description && [git.technology, app.technology].includes(app.description)))

/** `tags` as Git spells those it has: the styles of a workspace find them by their exact name. */
function spelledAsGit(tags: string, git: string): string {
  const known = new Map(splitTags(git).map((tag) => [tag.toLowerCase(), tag]))
  return splitTags(tags).map((tag) => known.get(tag.toLowerCase()) ?? tag).join(',')
}

function text(fields: Record<SyncField, string | undefined>, kind: SyncKind): SyncText {
  const out: SyncText = {}
  for (const field of FIELDS[kind]) if (fields[field]) out[field] = fields[field]
  return out
}

const tagsOf = (entity: Pick<Connection, 'tagOrder'>, tags: AppModel['tagSnapshots']) =>
  (entity.tagOrder ?? []).map((id) => tags[id]?.value).filter(Boolean).join(',')

function objectText(object: C4Object, tags: AppModel['tagSnapshots']): SyncText {
  const link = object.links?.[0]
  return text({
    // What the shape shows, as in Structurizr. The detailed documentation has no counterpart in the DSL.
    name: object.name, description: objectShortDescription(object), technology: technologyStringOf(object),
    tags: tagsOf(object, tags), url: link === undefined ? undefined : objectLinkUrl(link),
  }, KIND_OF_TYPE[object.type])
}

const connectionText = (connection: Connection, tags: AppModel['tagSnapshots']): SyncText => text({
  name: undefined, description: connection.label, technology: technologyStringOf(connection), tags: tagsOf(connection, tags), url: undefined,
}, 'relationship')

function grouped<T>(values: T[], keyOf: (value: T) => string | undefined): Map<string, T[]> {
  const groups = new Map<string, T[]>()
  for (const value of values) {
    const key = keyOf(value)
    if (key !== undefined) groups.set(key, [...groups.get(key) ?? [], value])
  }
  return groups
}

export interface AppItem extends Place {
  text: SyncText
  /** Came with the first import and is not followed: deployment, implied relationship. */
  imported: boolean
  /** For an implied relationship of the import: the relationship that it repeats at a higher level. */
  impliedBy?: string
  /** Of a deployment: it repeats an item of the model, under the same name. */
  deployed?: boolean
}

export function appItems(app: AppModel): Record<string, AppItem> {
  const items = record<AppItem>()
  for (const object of Object.values(app.objects)) {
    items[object.id] = {
      kind: KIND_OF_TYPE[object.type], ...(object.parentId ? { parentId: object.parentId } : {}),
      text: objectText(object, app.tagSnapshots), imported: object.properties?.[SOURCE_ID_PROPERTY] !== undefined,
      ...(object.properties?.[ENVIRONMENT_PROPERTY] || object.properties?.[SOURCE_INSTANCE_OF_PROPERTY] ? { deployed: true } : {}),
    }
  }
  for (const connection of Object.values(app.connections)) {
    if (connection.kind === 'lower') continue
    items[connection.id] = {
      kind: 'relationship', sourceId: connection.fromId, targetId: connection.toId,
      text: connectionText(connection, app.tagSnapshots), imported: connection.properties?.[SOURCE_ID_PROPERTY] !== undefined,
    }
  }
  const within = (id: string, holder: string | undefined): boolean => {
    let at: string | undefined = id
    for (let depth = 0; at !== undefined && depth < 100; depth += 1, at = items[at]?.parentId) if (at === holder) return true
    return false
  }
  const connections = Object.values(app.connections).filter(({ id }) => items[id])
  const bySource = grouped(connections, ({ properties }) => properties?.[SOURCE_ID_PROPERTY])
  for (const { id, fromId, toId, properties } of connections) {
    const linked = properties?.[LINKED_CONNECTION_PROPERTY]
    if (linked) {
      if (items[linked]) items[id].impliedBy = linked
      continue
    }
    // An import from before that property. Two of them may use the same number: the ends tell, then the words. Unsure, it repeats nothing: it must not go with a stranger.
    const number = properties?.[LINKED_RELATIONSHIP_PROPERTY]
    const all = number ? bySource.get(number)?.filter((other) => within(other.fromId, fromId) && within(other.toId, toId)) ?? [] : []
    const same = all.length > 1 ? all.filter((other) => nameOf('relationship', items[other.id].text) === nameOf('relationship', items[id].text)) : all
    if (same.length === 1) items[id].impliedBy = same[0].id
  }
  return items
}

const gitText = (item: SzElement | SzRelationship, kind: SyncKind): SyncText => text({
  name: 'name' in item ? (item.rawName ?? item.name) : undefined,
  description: item.description, technology: item.technology, tags: item.tags.join(','), url: item.url,
}, kind)

// ── Reading a commit ─────────────────────────────────────────────────────────

export function sourceOfFiles(files: Readonly<Record<string, string>>): DslSource {
  const directories = new Map<string, Set<string>>([['', new Set()]])
  for (const path of Object.keys(files)) {
    const parts = path.split('/')
    for (let depth = 0; depth < parts.length; depth += 1) {
      const directory = parts.slice(0, depth).join('/')
      directories.set(directory, (directories.get(directory) ?? new Set()).add(parts[depth]))
    }
  }
  return {
    read: (path) => (Object.hasOwn(files, path) ? files[path] : undefined),
    list: (path) => (directories.has(path) ? [...directories.get(path)!] : undefined),
  }
}

/** The marked copies to have parsed next to the files themselves; none when the workspace cannot be edited. */
export function markedCopies(files: Readonly<Record<string, string>>, root: string): Record<string, string> | undefined {
  const marked = markWorkspace(root, sourceOfFiles(files))
  return marked.editable ? Object.fromEntries(marked.copies) : undefined
}

export interface GitItem extends Place {
  /** Id in the official parser's JSON. */
  itemId: string
  stamped: boolean
  /** Its written id, when it is not the one it has here. */
  alias?: string
  text: SyncText
  /** Its declaration. Absent when it cannot be edited. */
  at?: { file: string; line: number }
}

/** An item that is new under this name: is it one of those that are gone from the same place, or one that MapleSpire already has there under this name? */
export interface RenameQuestion {
  key: string
  kind: SyncKind
  parentId?: string
  name: string
  candidates: string[]
}

export interface GitRead {
  items: Record<string, GitItem>
  problems: SyncProblem[]
  renames: RenameQuestion[]
  leftOut: LeftOut[]
  unread: string[]
  /** Followed ids that no item carries and that a file still holds, in a comment or in a file that nothing includes. */
  stillWritten: string[]
  /** Why nothing can be written to this workspace. */
  notEditable?: string[]
}

/** The items that other links follow: MapleSpire id by the id that a repository holds, the same one or its alias. */
export type Elsewhere = Readonly<Record<string, string>>

/** What a link follows: its base, or as much of it as this needs. */
export type Follows = Readonly<Record<string, Pick<SyncBase[string], 'alias'>>>

export function elsewhereOf(bases: readonly Follows[]): Elsewhere {
  const ids = record<string>()
  for (const [id, { alias }] of bases.flatMap((base) => Object.entries(base))) {
    ids[id] = id
    if (alias !== undefined) ids[alias] ??= id
  }
  return ids
}

export interface ReadInput {
  files: Readonly<Record<string, string>>
  root: string
  /** What the official parser reads in the files, and in the files with their marks. */
  json: string
  markedJson?: string
  base: SyncBase
  app: Record<string, AppItem>
  /** Ids that belonged to this link once. */
  retired: readonly string[]
  decisions: Decisions
  /** First link of a model that already exists: items are paired by name. */
  matchByName?: boolean
  /** What MapleSpire last sent is in these files for certain: merged, or committed directly. */
  arrived?: boolean
  /** First link after an import: MapleSpire id by JSON id. */
  imported?: Readonly<Record<string, string>>
  /** What the other links of this version follow. */
  elsewhere?: Elsewhere
  /** A stable id for a new item. */
  idFor: (key: string) => string
}

/** Between an id and its alias, in `retired`. */
const RETIRED_ALIAS = '='

const isImplied = (item: SzElement | SzRelationship) => 'linkedRelationshipId' in item && Boolean(item.linkedRelationshipId)
const foldName = (name: string) => name.trim().toLowerCase()

export function readGit(input: ReadInput): GitRead {
  const { base, app, decisions, elsewhere = {} } = input
  const workspace = parseWorkspaceJson(input.json)
  const marked = markWorkspace(input.root, sourceOfFiles(input.files))
  const located = !marked.editable ? marked
    : input.markedJson === undefined ? { editable: false as const, reasons: ['the marked copy was not read'] }
      : locateItems(marked, input.json, input.markedJson)

  const retired = input.retired.map((entry) => entry.split(RETIRED_ALIAS, 2))
  const issued = new Set([...Object.keys(base), ...retired.map(([id]) => id)])
  /** By the id written in the DSL. */
  const issuedAs = new Map([...retired.map(([id, alias = id]) => [alias, id] as const), ...Object.entries(base).map(([id, { alias = id }]) => [alias, id] as const)])
  const ids = new Map<string, string | DoubtfulId>()
  const claimed = new Set<string>()
  const renames: RenameQuestion[] = []
  const writtenId = (item: SzElement | SzRelationship) => item.properties[ID_PROPERTY]?.trim()
  const declared = [...workspace.elements, ...workspace.relationships].filter((item) => !isImplied(item))
  const carriers = grouped(declared, writtenId)
  // The repository may hold the ids of an earlier link, or of another workspace: the first run learns them.
  const first = input.matchByName || input.imported !== undefined
  for (const item of declared) {
    const written = writtenId(item)
    const kind = 'kind' in item ? item.kind : 'relationship'
    const own = written ? issuedAs.get(written) : input.imported?.[item.id]
    const alone = written !== undefined && carriers.get(written)!.length === 1
    // Copied here with its id from another workspace.
    const shared = written && alone && Object.hasOwn(elsewhere, written) && app[elsewhere[written]]?.kind === kind ? elsewhere[written] : undefined
    if (own !== undefined) {
      ids.set(item.id, own)
      claimed.add(own)
    } else if (shared !== undefined && !input.imported && !claimed.has(shared)) {
      ids.set(item.id, shared)
      claimed.add(shared)
    } else if (written && !(first && alone)) {
      ids.set(item.id, { id: written, reason: 'unknown id' })
      claimed.add(written)
    } else if (written) {
      const here = input.imported ? input.imported[item.id] : app[written]?.kind === kind ? written : undefined
      if (here === undefined || claimed.has(here)) continue
      ids.set(item.id, here)
      claimed.add(here)
    }
  }

  /** What an item without a written id may be. */
  const known: Record<string, Place & { last?: string; sent?: string; names: string[] }> = record()
  for (const [id, item] of Object.entries(base)) {
    const inGit = nameOf(item.kind, item.git), last = item.metAs ?? inGit
    // Two items may have swapped their names: only knowing that these arrived tells one from the other.
    const sent = input.arrived && item.sent ? nameOf(item.kind, { ...item.git, ...item.sent }) : inGit
    known[id] = { ...item, last, sent: sent === inGit ? last : sent, names: [last, nameOf(item.kind, app[id]?.text ?? {}), inGit] }
  }
  // An item that was kept here when it left Git, and that comes back under its name.
  const kept = retired.map(([id]) => id).filter((id) => app[id] && !known[id]).map((id) => [id, app[id]] as const)
  const declarable = (id: string) => app[id].impliedBy === undefined && !app[id].deployed
  for (const [id, item] of input.matchByName ? Object.entries(app).filter(([id]) => declarable(id)) : kept) {
    if (!known[id]) known[id] = { ...item, names: [nameOf(item.kind, item.text)] }
  }
  const placeKey = ({ kind, parentId, sourceId, targetId }: Place) => JSON.stringify([kind, parentId, sourceId, targetId])
  const knownAt = new Map<string, string[]>()
  for (const [id, item] of Object.entries(known)) {
    const key = placeKey(item)
    knownAt.set(key, [...(knownAt.get(key) ?? []), id])
  }
  const appAt = grouped(Object.keys(app).filter(declarable), (id) => placeKey(app[id]))
  const free = (place: Place) => (knownAt.get(placeKey(place)) ?? []).filter((id) => !claimed.has(id))
  const bind = (item: { id: string }, id: string) => { ids.set(item.id, id); claimed.add(id) }

  const freshId = (place: Place, name: string): string => {
    for (let n = 0; ; n += 1) {
      const id = input.idFor(JSON.stringify([placeKey(place), name, n]))
      if (issued.has(id) || claimed.has(id)) continue
      const there = app[id]
      // Written by a run that stopped before it could record it, whatever its name is now.
      if (!there || there.kind === place.kind) return id
    }
  }

  /** Pairs the items of one place with the free known ones of that place. */
  const resolvePlace = (place: Place, items: Array<{ id: string; name: string }>) => {
    let left = items.filter(({ id }) => !ids.has(id))
    const written = new Set(items.map(({ name }) => name.trim()))
    const met = (name: 'last' | 'sent') => free(place).filter((id) => written.has((known[id][name] ?? '').trim())).length
    // Someone may have taken back what was sent: the names that are there tell.
    const sentFirst = met('sent') >= met('last')
    const namesOf = ({ last, sent, names }: (typeof known)[string]) => (last === undefined || sent === undefined || last === sent ? names : sentFirst ? [sent, ...names] : [last, sent, ...names])
    const ranks = Math.max(0, ...free(place).map((id) => namesOf(known[id]).length))
    /** Items whose name several known ones have. */
    const twins = new Map<string, string[]>()
    // An exact name of any of them comes before a close one.
    for (const fold of [(name: string) => name.trim(), foldName]) {
      for (let index = 0; index < ranks; index += 1) {
        left = left.filter((item) => {
          if (twins.has(item.id)) return true
          const found = free(place).filter((id) => {
            const name = namesOf(known[id])[index]
            return name !== undefined && fold(name) === fold(item.name)
          })
          // Relationships that say the same between the same two ends: any of them will do.
          if (found.length === 1 || (found.length > 1 && place.kind === 'relationship')) {
            bind(item, found[0])
            return false
          }
          if (found.length > 1) twins.set(item.id, found)
          return true
        })
      }
    }
    if (left.length === 0) return
    // Something of MapleSpire, of another workspace maybe, that is already there under this name.
    const there = (name: string, fold = foldName) => (input.matchByName ? [] : (appAt.get(placeKey(place)) ?? [])
      .filter((id) => !claimed.has(id) && !Object.hasOwn(base, id) && fold(nameOf(place.kind, app[id].text)) === fold(name)))
    if (place.kind === 'relationship') {
      // The same words between the same two ends: there is nothing to ask.
      left = left.filter((item) => {
        if (app[freshId(place, item.name)]) return true
        const same = there(item.name, (name) => name.trim())[0] ?? there(item.name)[0]
        if (same !== undefined) bind(item, same)
        return same === undefined
      })
      const candidates = free(place).filter((id) => Object.hasOwn(base, id) || input.matchByName)
      if (left.length === 1 && candidates.length === 1) return bind(left[0], candidates[0])
    }
    for (const item of left) {
      const fresh = freshId(place, item.name)
      const same = place.kind === 'relationship' || app[fresh] ? [] : there(item.name)
      // An item whose id is written cannot come back without it under another name.
      const renamed = place.kind === 'relationship' || input.matchByName ? [] : free(place).filter((id) => Object.hasOwn(base, id) && !base[id].stamped)
      const candidates = [...new Set([...(twins.get(item.id) ?? []).filter((id) => !claimed.has(id)), ...same, ...renamed])]
      const key = `renamed:${JSON.stringify([place.kind, place.parentId ?? null, item.name])}`
      const choice = candidates.length > 0 ? decisions[key]?.choice : 'new'
      if (choice === 'new') bind(item, fresh)
      else if (choice !== undefined && candidates.includes(choice)) bind(item, choice)
      else renames.push({ key, kind: place.kind, ...(place.parentId ? { parentId: place.parentId } : {}), name: item.name, candidates })
    }
  }

  const children = new Map<string | undefined, SzElement[]>()
  for (const element of workspace.elements) {
    if (!(element.kind in FIELDS)) continue
    children.set(element.parentId, [...(children.get(element.parentId) ?? []), element])
  }
  const resolveChildren = (parent: string | undefined, parentId: string | undefined) => {
    const siblings = children.get(parent) ?? []
    for (const kind of new Set(siblings.map((element) => element.kind as ElementKind))) {
      resolvePlace({ kind, ...(parentId ? { parentId } : {}) },
        siblings.filter((element) => element.kind === kind).map(({ id, name }) => ({ id, name })))
    }
    for (const { id } of siblings) {
      const own = ids.get(id)
      if (typeof own === 'string') resolveChildren(id, own)
    }
  }
  resolveChildren(undefined, undefined)

  const between = new Map<string, { place: Place; items: Array<{ id: string; name: string }> }>()
  for (const relationship of workspace.relationships) {
    const sourceId = ids.get(relationship.sourceId), targetId = ids.get(relationship.destinationId)
    if (isImplied(relationship) || typeof sourceId !== 'string' || typeof targetId !== 'string') continue
    const place: Place = { kind: 'relationship', sourceId, targetId }
    const entry = between.get(placeKey(place)) ?? { place, items: [] }
    entry.items.push({ id: relationship.id, name: relationship.description || relationship.technology || '' })
    between.set(placeKey(place), entry)
  }
  for (const { place, items } of between.values()) resolvePlace(place, items)

  const model = buildSyncModel(workspace, (item) => (isImplied(item) ? undefined : ids.get(item.id)))
  const items = record<GitItem>()
  for (const item of [...workspace.elements, ...workspace.relationships]) {
    const id = ids.get(item.id)
    if (typeof id !== 'string') continue
    const element = Object.hasOwn(model.elements, id) ? model.elements[id] : undefined
    const relationship = Object.hasOwn(model.relationships, id) ? model.relationships[id] : undefined
    const kind = element?.type ?? (relationship ? 'relationship' : undefined)
    if (!kind) continue
    const at = located.editable ? located.located.get(item.id) : undefined
    items[id] = {
      kind, itemId: item.id, stamped: Boolean(writtenId(item)), ...(writtenId(item) && writtenId(item) !== id ? { alias: writtenId(item) } : {}), text: gitText(item, kind),
      ...(element?.parentId ? { parentId: element.parentId } : {}),
      ...(relationship ? { sourceId: relationship.sourceId, targetId: relationship.targetId } : {}),
      ...(at ? { at: { file: at.file, line: at.statement.line } } : {}),
    }
  }
  const texts = Object.values(input.files)
  const stillWritten = Object.keys(base).filter((id) => base[id].stamped && !Object.hasOwn(items, id) && texts.some((file) => file.includes(base[id].alias ?? id)))
  return {
    items, renames, stillWritten, leftOut: model.leftOut, unread: model.unread,
    // Without an id, an item waits for an answer about itself, about an end or a parent, or for one of those to be corrected, or is one that no link follows.
    problems: model.problems.filter(({ reason }) => reason !== 'unresolved'),
    ...(located.editable ? {} : { notEditable: located.reasons }),
  }
}

// ── Comparing the two sides ──────────────────────────────────────────────────

export interface FieldChange {
  id: string
  field: SyncField
  from: string
  to: string
}

export interface Conflict {
  key: string
  id: string
  field: SyncField
  git: string
  app: string
}

/** A followed item that left Git, with what goes with it: its children and their relationships, followed or not. */
export interface GoneItem {
  key: string
  id: string
  others: string[]
  /** Of all that would go, as it is now: the answer "delete" gives it back as `seen.app`, and is not applied to anything else. */
  signature: string
}

/** A change of one entity of MapleSpire, on some of its fields. */
export interface EntityPatch {
  /** The values it replaces: anything else there means that someone wrote meanwhile. */
  expect: Record<string, unknown>
  /** `null` removes the field. */
  set: Record<string, unknown>
}

export interface Comparison {
  /** From Git to MapleSpire. */
  inbound: FieldChange[]
  objects: Record<string, EntityPatch>
  connections: Record<string, EntityPatch>
  newObjects: Record<string, C4Object>
  newConnections: Record<string, Connection>
  newTags: Record<string, Tag>
  /** Ids to delete in MapleSpire, as the user chose. */
  remove: string[]
  /** From MapleSpire to Git. */
  outbound: FieldChange[]
  conflicts: Conflict[]
  /** Followed items that left Git: the user decides. */
  gone: GoneItem[]
  /** Followed items that left MapleSpire and are still in Git. */
  removedInApp: string[]
  /** Items of MapleSpire that no link follows. */
  onlyInApp: string[]
  /** Items that Git puts elsewhere: under another parent, between other ends, or in what MapleSpire deleted. Not carried over. */
  moved: Array<{ id: string; name: string }>
  /** The base once the changes above are written. */
  base: SyncBase
  retired: string[]
}

export interface CompareInput {
  git: GitRead
  json: string
  base: SyncBase
  app: AppModel
  items: Record<string, AppItem>
  decisions: Decisions
  retired: readonly string[]
  defaultDomainId?: string
  elsewhere?: Elsewhere
}

export function compare({ git, json, base, app, items, decisions, retired, defaultDomainId, elsewhere = {} }: CompareInput): Comparison {
  const others = new Set(Object.values(elsewhere))
  const mapped = mapWorkspace(parseWorkspaceJson(json))
  const bySource = <T extends { properties?: Record<string, string> }>(entities: T[]) =>
    new Map(entities.map((entity) => [entity.properties?.[SOURCE_ID_PROPERTY], entity]))
  const mappedObjects = bySource(mapped.objects), mappedConnections = bySource(mapped.connections)
  const mappedTags = Object.fromEntries(mapped.tags.map((tag) => [tag.tagId, tag]))

  const out: Comparison = {
    inbound: [], objects: record(), connections: record(), newObjects: record(), newConnections: record(), newTags: record(),
    remove: [], outbound: [], conflicts: [], gone: [], removedInApp: [], onlyInApp: [], moved: [], base: record(), retired: [...retired],
  }

  const impliedBy = grouped(Object.entries(items), ([, item]) => item.impliedBy)
  for (const [id, item] of Object.entries(git.items)) {
    const old = Object.hasOwn(base, id) ? base[id] : undefined
    const there = items[id]
    if (!there) {
      if (old) {
        out.removedInApp.push(id)
        const name = nameOf(item.kind, item.text)
        const { metAs: _, ...rest } = old
        out.base[id] = name === nameOf(item.kind, old.git) ? rest : { ...rest, metAs: name }
        continue
      }
      const missing = [item.parentId, item.sourceId, item.targetId].some((other) =>
        other !== undefined && !Object.hasOwn(items, other) && !Object.hasOwn(out.newObjects, other))
      if (missing) out.moved.push({ id, name: item.text.name ?? item.text.description ?? '' })
      const created = missing ? undefined : create(id, item)
      if (created) out.base[id] = { ...placeOf(item), ...stampOf(item), git: item.text, app: created }
      continue
    }
    const elsewhere = there.parentId !== item.parentId || there.sourceId !== item.sourceId || there.targetId !== item.targetId
    const next: BaseItem = old
      ? { ...placeOf(elsewhere ? old : item), ...stampOf(item), git: { ...old.git }, app: { ...old.app } }
      : { ...placeOf(item), ...stampOf(item), git: { ...item.text }, app: { ...there.text } }
    const open = new Set(old ? old.open : differing(item.kind, item.text, there.text))
    if (elsewhere) out.moved.push({ id, name: item.text.name ?? item.text.description ?? '' })
    const sent = { ...old?.sent }
    const settle = (field: SyncField, app: string | undefined) => {
      open.delete(field)
      put(next.git, field, item.text[field])
      put(next.app, field, app)
    }
    const received: SyncField[] = []
    const send = (field: SyncField, from: string, to: string) => out.outbound.push({ id, field, from, to: field === 'tags' ? spelledAsGit(to, from) : to })
    for (const field of FIELDS[item.kind]) {
      const g = item.text[field] ?? '', a = there.text[field] ?? ''
      if (sent[field] !== undefined && !open.has(field) && sameText(field, sent[field], g)) {
        put(next.git, field, g)
        put(next.app, field, g)
        delete sent[field]
      }
      // Git went on without what was sent: the same value, later, would be someone's own.
      if (!sameText(field, next.git[field], g)) delete sent[field]
      const inGit = open.has(field) || !sameText(field, next.git[field], g)
      const inApp = open.has(field) || !sameText(field, next.app[field], a)
      if (inGit && inApp && !sameText(field, g, a)) {
        const key = `field:${id}:${field}`
        const answer = decisions[key]
        // What a run wrote before it stopped: MapleSpire words some technologies its own way.
        if (field === 'technology' && sameText(field, asReceived(id, item, g), a)) {
          settle(field, a)
          continue
        }
        // An export writes the detailed description in the DSL when there are two.
        if (field === 'description' && item.kind !== 'relationship' && sameText(field, objectDetailedDescription(app.objects[id]), g)) {
          settle(field, a)
          continue
        }
        const current = answer?.seen?.git === g && answer.seen.app === a ? answer.choice : undefined
        if (current === 'git') received.push(field)
        else if (current === 'app') {
          open.delete(field)
          put(next.git, field, g)
          // Differs from `a`, so that the field stays to be sent.
          put(next.app, field, g)
          send(field, g, a)
        } else out.conflicts.push({ key, id, field, git: g, app: a })
      } else if (inGit && inApp) settle(field, a)
      else if (inGit) received.push(field)
      else if (inApp) send(field, g, a)
    }
    if (received.length > 0) {
      const written = receive(id, item, received)
      for (const [other, { text: repeated }] of impliedBy.get(id) ?? []) {
        const same = received.filter((field) => sameText(field, repeated[field], there.text[field]))
        if (same.length > 0) receive(other, item, same)
      }
      for (const field of received) {
        out.inbound.push({ id, field, from: there.text[field] ?? '', to: item.text[field] ?? '' })
        settle(field, written[field])
      }
    }
    if (nameOf(item.kind, item.text) !== nameOf(item.kind, next.git)) next.metAs = nameOf(item.kind, item.text)
    if (open.size > 0) next.open = [...open]
    if (Object.keys(sent).length > 0) next.sent = sent
    out.base[id] = next
  }

  // Not gone while something may still be it.
  const doubtful = new Set([
    ...git.renames.flatMap(({ candidates }) => candidates), ...git.problems.flatMap(({ id, expected }) => [id, expected]), ...git.stillWritten,
  ].filter((id) => id !== undefined))
  for (let size = -1; size !== doubtful.size;) {
    size = doubtful.size
    for (const [id, { parentId, sourceId, targetId }] of Object.entries(base)) {
      if ([parentId, sourceId, targetId].some((other) => other !== undefined && doubtful.has(other))) doubtful.add(id)
    }
  }
  const missing = Object.keys(base).filter((id) => !Object.hasOwn(git.items, id))
  // An id that this link never gave may stand for any of them.
  const unsure = git.unread.length > 0 || git.problems.some(({ reason }) => reason === 'unknown id')
  const left = unsure ? [] : missing.filter((id) => items[id] && !doubtful.has(id))
  // Another workspace still holds the others: they stay, and this link lets them go.
  const gone = new Set(left.filter((id) => !others.has(id)))
  /** One question for a system and all that it holds here, now: `question` lists the same. */
  const askedWith = (id: string, met = new Set([id])): string => {
    const { parentId, sourceId, targetId } = items[id]
    const holder = [parentId, sourceId, targetId].find((other) => other !== undefined && gone.has(other) && !met.has(other))
    return holder === undefined ? id : askedWith(holder, met.add(holder))
  }
  /** What cannot stay without these items, and that Git does not hold elsewhere. */
  const dependents = (ids: string[]): string[] => {
    const all = new Set(ids)
    for (let size = 0; size !== all.size;) {
      size = all.size
      for (const [id, { parentId, sourceId, targetId, impliedBy }] of Object.entries(items)) {
        if (!Object.hasOwn(git.items, id) && [parentId, sourceId, targetId, impliedBy].some((other) => other !== undefined && all.has(other))) all.add(id)
      }
    }
    return [...all].slice(ids.length)
  }
  /**
   * The signature covers all that would go, and not only what the sync follows: the detailed description too.
   * Undefined when Git, or another workspace, still holds something that MapleSpire keeps in there: deleting would leave it without a parent or an end.
   */
  const question = (id: string): GoneItem | undefined => {
    const rest = dependents([id])
    const all = new Set([id, ...rest])
    const held = rest.some((other) => others.has(other)) || Object.keys(git.items).some((other) => items[other]
      && [items[other].parentId, items[other].sourceId, items[other].targetId].some((holder) => holder !== undefined && all.has(holder)))
    return held ? undefined : { key: `gone:${id}`, id, others: rest, signature: `${rest.length}:${hashOf([...all].sort().map((other) => JSON.stringify([other, items[other].text, app.objects[other] ?? app.connections[other]])).join('\n'))}` }
  }
  const questions = new Map<string, GoneItem | undefined>()
  for (const id of missing) {
    const retired = base[id].alias === undefined ? id : `${id}${RETIRED_ALIAS}${base[id].alias}`
    // Deleted here, and the answer may still be that it is the one Git renamed.
    if (!items[id] && doubtful.has(id)) out.base[id] = base[id]
    else if (!items[id] || (others.has(id) && left.includes(id))) out.retired.push(retired)
    else if (!gone.has(id)) out.base[id] = base[id]
    else {
      const asked = askedWith(id)
      if (!questions.has(asked)) questions.set(asked, question(asked))
      const about = questions.get(asked)
      const answer = about && decisions[about.key]
      if (answer?.choice === 'delete' && answer.seen?.app === about?.signature) out.remove.push(id)
      else if (answer?.choice !== 'keep') {
        out.base[id] = base[id]
        if (about && !out.gone.includes(about)) out.gone.push(about)
        continue
      }
      out.retired.push(retired)
    }
  }
  out.remove.push(...dependents(out.remove))
  const removed = new Set(out.remove)
  for (const [id, item] of Object.entries(items)) {
    if (!Object.hasOwn(out.base, id) && !Object.hasOwn(git.items, id) && !item.imported && !removed.has(id) && !others.has(id) && !doubtful.has(id)) out.onlyInApp.push(id)
  }
  return out

  function tagFor(value: string): Tag | TagSnapshot {
    const found = Object.values(app.tagSnapshots).find((tag) => tag.value === value)
    if (found) return found
    const tag = importedTag(value)
    // Two values may give one id: "A B" and "a-b".
    const taken = app.tagSnapshots[tag.tagId] ?? out.newTags[tag.tagId]
    if (taken && taken.value !== value) return taken
    out.newTags[tag.tagId] = tag
    return tag
  }

  /** Adds an item of Git to MapleSpire, and gives its text there. */
  function create(id: string, item: GitItem): SyncText | undefined {
    const retag = (entity: { tagOrder?: string[] }) => {
      const order = [...new Set((entity.tagOrder ?? []).map((tagId) => tagFor(mappedTags[tagId].value).tagId))]
      return { tagOrder: order, tagAssignments: Object.fromEntries(order.map((tagId) => [tagId, { tagId }])) }
    }
    if (item.kind === 'relationship') {
      const connection = mappedConnections.get(item.itemId)
      if (!connection) return undefined
      out.newConnections[id] = plain({ ...connection, id, fromId: item.sourceId!, toId: item.targetId!, ...retag(connection) })
      return connectionText(out.newConnections[id], { ...app.tagSnapshots, ...out.newTags })
    }
    const object = mappedObjects.get(item.itemId)
    if (!object) return undefined
    const { parentId: _mappedParent, ...rest } = object
    out.newObjects[id] = plain({
      ...rest, id, ...(item.parentId ? { parentId: item.parentId } : {}), ...(defaultDomainId ? { domainId: defaultDomainId } : {}), ...retag(object),
    })
    // As it is here: a tag of Git may be known under another spelling.
    return objectText(out.newObjects[id], { ...app.tagSnapshots, ...out.newTags })
  }

  function asReceived(id: string, item: GitItem, technology: string): string | undefined {
    const isObject = item.kind !== 'relationship'
    const entity = (isObject ? app.objects[id] : app.connections[id]) as Entity
    return technologyStringOf({ ...entity, ...technologyFields(id, entity, technology, isObject) })
  }

  /** Writes the text of Git in the fields of an existing entity, and gives its text after that. */
  function receive(id: string, item: GitItem, fields: SyncField[]): SyncText {
    const isObject = item.kind !== 'relationship'
    const entity = (isObject ? app.objects[id] : app.connections[id]) as Entity
    const set: Record<string, unknown> = {}
    for (const field of fields) {
      const value = item.text[field]?.trim() ?? ''
      if (field === 'name') set.name = value
      else if (field === 'description' && !isObject) set.label = value
      else if (field === 'description' && Object.hasOwn(entity, 'shortDescription')) set.shortDescription = value
      else if (field === 'description') set.description = value || null
      else if (field === 'url') {
        const [first, ...others] = entity.links ?? []
        const label = first !== undefined && typeof first !== 'string' ? first.label : undefined
        set.links = value ? [objectLink(value, label), ...others] : others
      } else if (field === 'technology') Object.assign(set, technologyFields(id, entity, value, isObject))
      else {
        const wanted = splitTags(value)
        const kept = (entity.tagOrder ?? []).filter((tagId) => {
          const known = app.tagSnapshots[tagId]?.value
          return known === undefined || wanted.includes(known)
        })
        const have = new Set(kept.map((tagId) => app.tagSnapshots[tagId]?.value))
        const order = [...new Set([...kept, ...wanted.filter((tag) => !have.has(tag)).map((tag) => tagFor(tag).tagId)])]
        set.tagOrder = order
        set.tagAssignments = Object.fromEntries(order.map((tagId) => [tagId, entity.tagAssignments?.[tagId] ?? { tagId }]))
      }
    }
    const after = { ...entity } as Record<string, unknown>
    const expect: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(set)) {
      expect[key] = (entity as unknown as Record<string, unknown>)[key] ?? null
      if (value === null) delete after[key]
      else after[key] = value
    }
    out[isObject ? 'objects' : 'connections'][id] = { expect: plain(expect), set: plain(set) }
    const tags = { ...app.tagSnapshots, ...out.newTags }
    return isObject ? objectText(after as unknown as C4Object, tags) : connectionText(after as unknown as Connection, tags)
  }
}

/** FNV-1a. */
function hashOf(text: string): string {
  let hash = 0x811c9dc5
  for (const char of text) hash = Math.imul(hash ^ char.codePointAt(0)!, 0x01000193)
  return (hash >>> 0).toString(16)
}

type Entity = Pick<Partial<C4Object>,
  'links' | 'tagOrder' | 'tagAssignments' | 'technologyUsages' | 'technologyUsageOrder' | 'icon' | 'iconAssignment'>

/** A technology that is already there keeps its role, notes and catalog link. */
function technologyFields(id: string, entity: Entity, value: string, isObject: boolean): Record<string, unknown> {
  const current = orderedTechnologyUsages(entity.technologyUsages, entity.technologyUsageOrder)
  const usages: Record<string, TechnologyUsage> = {}
  const order: string[] = []
  for (const [index, spec] of parseTechnologies(value).entries()) {
    const same = current.find(({ id: usageId, snapshot }) => snapshot.name === spec.name && !order.includes(usageId))
    const created = same ? undefined : Object.values(seededTechnologyUsages(`${id}_${index}`, [
      { name: spec.name, ...(spec.version ? { usedVersion: spec.version } : {}) },
    ]))[0]
    const { usedVersion: _previous, ...kept } = same ?? created!
    const usage: TechnologyUsage = { ...kept, ...(spec.version ? { usedVersion: spec.version } : {}) }
    usages[usage.id] = usage
    order.push(usage.id)
  }
  const first = order[0] === undefined ? undefined : usages[order[0]].snapshot.name
  const followsIcon = isObject && !entity.iconAssignment && (entity.icon ?? undefined) === current[0]?.snapshot.name
  return { technologyUsages: usages, technologyUsageOrder: order, ...(followsIcon ? { icon: first ?? null } : {}) }
}

/**
 * What a workspace shares with the model that is already there: MapleSpire id by JSON id.
 * Items pair by their written id, or by their name and place. A relationship also needs
 * the same words: two files may well say two things about the same two systems.
 */
export function pairWithModel(input: Omit<ReadInput, 'base' | 'app' | 'retired' | 'decisions' | 'matchByName' | 'imported'> & { app: AppModel }): Record<string, string> {
  const app = appItems(input.app)
  const git = readGit({ ...input, app, base: {}, retired: [], decisions: {}, matchByName: true })
  const known = record<string>()
  for (const [id, { itemId, kind, text }] of Object.entries(git.items)) {
    if (app[id] && (kind !== 'relationship' || foldName(nameOf(kind, text)) === foldName(nameOf(kind, app[id].text)))) known[itemId] = id
  }
  // The relationships that the parser deduces for the parents are on the views too. Each goes with the one it
  // repeats: shared when that one is, and otherwise each workspace has its own.
  const implied = parseWorkspaceJson(input.json).relationships.filter(isImplied), repeats = grouped(Object.keys(app), (id) => app[id].impliedBy)
  // One may repeat another that is implied too.
  for (let size = -1; size !== Object.keys(known).length;) {
    size = Object.keys(known).length
    for (const { id, sourceId, destinationId, linkedRelationshipId } of implied) {
      const same = repeats.get(known[linkedRelationshipId!])?.find((other) => app[other].sourceId === known[sourceId] && app[other].targetId === known[destinationId])
      if (same !== undefined) known[id] = same
    }
  }
  return known
}

/**
 * The first base after an import: each item holds what its own side was given. For one that
 * was there before (`known`, in `app`), the fields that differ are left open: neither value is the older one.
 */
export function baseOfImport(git: GitRead, plan: AppModel, known: readonly string[] = [], app: AppModel = plan): SyncBase {
  // An import leaves alone a tag that is already there: the item shows that one, and nobody renamed it.
  const planned = appItems({ ...plan, tagSnapshots: { ...plan.tagSnapshots, ...app.tagSnapshots } }), there = appItems(app), before = new Set(known)
  const base: SyncBase = {}
  for (const [id, item] of Object.entries(git.items)) {
    if (!planned[id] && !before.has(id)) continue
    const open = planned[id] || !there[id] ? [] : differing(item.kind, item.text, there[id].text)
    // Deleted here since: the comparison says so.
    base[id] = { ...placeOf(item), ...stampOf(item), git: item.text, app: (planned[id] ?? there[id] ?? item).text, ...(open.length > 0 ? { open } : {}) }
  }
  return base
}

// ── Writing to Git ───────────────────────────────────────────────────────────

export interface GitEdit {
  id: string
  field: SyncField | 'id'
  value: string
}

export interface OutboundPlan {
  /** New text of the changed files. */
  files: Record<string, string>
  written: Array<GitEdit & { itemId: string }>
  refused: Array<GitEdit & { reason: RefusedEdit['reason'] | 'not editable' }>
}

export function editFiles(files: Readonly<Record<string, string>>, git: GitRead, edits: readonly GitEdit[]): OutboundPlan {
  const plan: OutboundPlan = { files: record(), written: [], refused: [] }
  const byFile = new Map<string, Array<{ edit: GitEdit; dsl: DslEdit }>>()
  for (const edit of edits) {
    const at = git.items[edit.id]?.at
    if (!at) plan.refused.push({ ...edit, reason: 'not editable' })
    else byFile.set(at.file, [...(byFile.get(at.file) ?? []), { edit, dsl: { line: at.line, field: edit.field, value: edit.value } }])
  }
  for (const [file, wanted] of byFile) {
    const { text: after, refused } = applyDslEdits(files[file], wanted.map(({ dsl }) => dsl))
    if (after !== files[file]) plan.files[file] = after
    for (const { edit, dsl } of wanted) {
      const no = refused.find((entry) => entry.edit === dsl)
      if (no) plan.refused.push({ ...edit, reason: no.reason })
      else plan.written.push({ ...edit, itemId: git.items[edit.id].itemId })
    }
  }
  return plan
}

/** The edits that write the id of every item that does not carry it yet. */
export const stampEdits = (git: GitRead): GitEdit[] => Object.entries(git.items)
  .filter(([, item]) => !item.stamped && item.at)
  .map(([id]) => ({ id, field: 'id', value: id }))

type JsonNode = Record<string, unknown>

/**
 * What the official parser reads after the edits must be what it read before,
 * plus the edits. Gives the differences, empty when the files may be sent.
 *
 * The items are paired by their JSON id: the parser numbers them in the order of
 * the text, which an edit of a value does not change.
 */
export function verifyEdits(before: string, after: string, written: OutboundPlan['written']): string[] {
  const [was, is] = [before, after].map((json) => JSON.parse(json) as { model?: unknown; views?: unknown })
  const [old, now] = [itemsOf(was.model), itemsOf(is.model)]
  const wrong: string[] = []
  if ([...old.keys()].join() !== [...now.keys()].join()) return ['the edited files do not declare the same items']
  const byItem = new Map<string, Map<string, string>>()
  for (const { itemId, field, value } of written) byItem.set(itemId, (byItem.get(itemId) ?? new Map()).set(field, value))
  // In a deployment, a relationship may take its values from the one of the model
  // without saying so: `a -/> b { a -> proxy }`.
  const deployed = new Set(itemsOf((was.model as { deploymentNodes?: unknown } | undefined)?.deploymentNodes).keys())
  const repeated = new Set(written.map(({ itemId, field }) => JSON.stringify([field, old.get(itemId)?.[field] ?? '', now.get(itemId)?.[field] ?? ''])))
  for (const [id, node] of old) {
    const other = now.get(id)!
    // An implied relationship repeats the one it comes from, which may be implied too.
    let from = id
    for (let up = node; !byItem.has(from) && typeof up?.linkedRelationshipId === 'string'; up = old.get(from)!) from = up.linkedRelationshipId
    const edits = byItem.get(from)
    const implied = !byItem.has(id) && edits !== undefined
    for (const key of new Set([...Object.keys(node), ...Object.keys(other)])) {
      const left = node[key], right = other[key]
      if (JSON.stringify(left) === JSON.stringify(right)) continue
      if (implied && key !== 'sourceId' && key !== 'destinationId') continue
      if (deployed.has(String(node.sourceId)) && repeated.has(JSON.stringify([key, left ?? '', right ?? '']))) continue
      if (key === 'properties') {
        const { [ID_PROPERTY]: _old, ...restLeft } = (left ?? {}) as Record<string, string>
        const { [ID_PROPERTY]: stamp, ...restRight } = (right ?? {}) as Record<string, string>
        if (JSON.stringify(sorted(restLeft)) === JSON.stringify(sorted(restRight)) && stamp === edits?.get('id')) continue
      } else if (key === 'tags') {
        const wanted = edits?.get('tags')
        if (wanted !== undefined && authorTags(right, left, wanted)) continue
      } else if (edits?.has(key) && sameText(key as SyncField, edits.get(key), typeof right === 'string' ? right : '')) continue
      wrong.push(`item ${id}: "${key}" is not what was written`)
    }
  }
  // Every edit must have landed, not only leave the rest alone.
  for (const { itemId, field, value } of written) {
    const node = now.get(itemId)
    const read = field === 'id' ? (node?.properties as Record<string, string> | undefined)?.[ID_PROPERTY]
      : field === 'tags' ? undefined : node?.[field]
    if (field !== 'tags' && !sameText('name', value, typeof read === 'string' ? read : '')) wrong.push(`item ${itemId}: "${field}" was not written`)
    if (field === 'tags' && !authorTags(node?.tags, old.get(itemId)?.tags, value)) wrong.push(`item ${itemId}: "tags" was not written`)
  }
  return [...new Set(wrong)]
}

const DEFAULT_TAGS = new Set(['Element', 'Person', 'Software System', 'Container', 'Component', 'Relationship'])

/** `tags` starts with the parser's own tags, one for a relationship and two for an element, and they stay. */
function authorTags(after: unknown, before: unknown, wanted: string): boolean {
  const list = (value: unknown) => splitTags(typeof value === 'string' ? value : '')
  const [first, second] = list(before)
  const own = [first, ...(first === 'Element' ? [second] : [])].filter((tag) => DEFAULT_TAGS.has(tag))
  const expected = new Set([...own, ...splitTags(wanted)])
  const read = new Set(list(after))
  return read.size === expected.size && [...read].every((tag) => expected.has(tag))
}

/** Every item of the model by its id, without the items that it contains. */
function itemsOf(model: unknown): Map<string, JsonNode> {
  const found = new Map<string, JsonNode>()
  const visit = (node: unknown) => {
    if (typeof node !== 'object' || node === null) return
    if (!Array.isArray(node) && typeof (node as JsonNode).id === 'string') {
      const { id } = node as { id: string }
      const own = Object.entries(node).filter(([, value]) => !(Array.isArray(value)
        && value.some((entry) => typeof entry === 'object' && entry !== null && 'id' in entry)))
      found.set(id, Object.fromEntries(own))
    }
    Object.values(node).forEach(visit)
  }
  visit(model)
  return found
}

const sorted = (entries: Record<string, string>) => Object.entries(entries).sort(([a], [b]) => (a < b ? -1 : 1))

const stampOf = ({ stamped, alias }: Pick<BaseItem, 'stamped' | 'alias'>) => ({ stamped, ...(alias ? { alias } : {}) })

function placeOf({ kind, parentId, sourceId, targetId }: Place): Place {
  return { kind, ...(parentId ? { parentId } : {}), ...(sourceId ? { sourceId } : {}), ...(targetId ? { targetId } : {}) }
}
function put(target: SyncText, field: SyncField, value: string | undefined): void {
  if (value) target[field] = value
  else delete target[field]
}
const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T
/** Ids come from a file: `__proto__` must be a key like another. */
const record = <T>(): Record<string, T> => Object.create(null) as Record<string, T>
