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
 * One version of a repository's model, indexed by MapleSpire id: what the sync
 * compares, so that a renamed system is the same system and keeps its children.
 *
 * An item enters the model only when its id is certain. Everything else is
 * listed, in `problems` or in `leftOut`, and `isDeleted` reads those lists and
 * the text of the files: an item that is missing from the model has not
 * necessarily left the repository.
 */

import { ID_PROPERTY } from '../cst/edit'
import { DSL_IDENTIFIER_PROPERTY } from '../json/provenance'
import type { SzElement, SzElementKind, SzRelationship, SzWorkspace } from '../json/types'
import type { ElementKind } from '../types'

export { ID_PROPERTY }

interface SyncFields {
  description?: string
  technology?: string
  url?: string
  /** Author tags, in DSL order. */
  tags: string[]
  /** As written, without the id and the parser's own identifier. */
  properties: Record<string, string>
}

export interface SyncElement extends SyncFields {
  type: ElementKind
  /** As written, outer spaces included: compare through `comparable`. */
  name: string
  /** MapleSpire id. */
  parentId?: string
}

export interface SyncRelationship extends SyncFields {
  /** MapleSpire ids. */
  sourceId: string
  targetId: string
}

/**
 * An element or a written relationship that must have an id and has no usable one.
 * Custom elements are among them: `person` becomes `element` in one word, and the
 * person must not read as deleted. Nothing turns into a deployment that way.
 */
export interface SyncProblem {
  /** Id in the official parser's JSON. */
  itemId: string
  /** The MapleSpire id, when the item carries one. */
  id?: string
  /** For `contradicted`: the id that the binding table gives. */
  expected?: string
  reason:
    /** Neither the DSL nor the caller knows its id. */
    | 'unresolved'
    /** The id written in the DSL was never given to anything here: a typing mistake, or a copy from elsewhere. */
    | 'unknown id'
    /** The id written in the DSL is not the one of the binding table. */
    | 'contradicted'
    /** Several items carry this id. */
    | 'duplicate'
    /** Its own id is fine; its parent or one of its ends is in this list. */
    | 'depends on another problem'
}

/**
 * Something the repository contains and this model does not.
 *
 * `parseWorkspaceJson` does not read documentation, decisions, health checks and
 * the metadata of custom elements, so they are not listed. Styles and the
 * settings of the workspace are not either. None of them carries an id.
 */
export interface LeftOut {
  what: SzElementKind | 'relationship' | 'impliedRelationship' | 'group' | 'perspective' | 'interactionStyle' | 'view'
  /** Id in the official parser's JSON, for a group the one of each element in it; a view's key. */
  itemId: string
  /** For people: what it is, and on what. */
  label: string
  /** The MapleSpire id, when the item carries one. */
  id?: string
}

export interface SyncModel {
  elements: Record<string, SyncElement>
  relationships: Record<string, SyncRelationship>
  problems: SyncProblem[]
  leftOut: LeftOut[]
  /** What the model of the JSON holds and `parseWorkspaceJson` could not read. */
  unread: string[]
}

/** An id that is written but not to be trusted, with the reason. */
export interface DoubtfulId {
  id: string
  expected?: string
  reason: 'unknown id' | 'contradicted'
}

/** The MapleSpire id of an item, or undefined when it is not known for certain. */
export type IdResolver = (item: SzElement | SzRelationship) => string | DoubtfulId | undefined

/**
 * The id written in the DSL, else the one of the binding table, which holds it
 * until it is written. An id that is written but blank is a mistake to report:
 * the table is not asked to repair it. Neither is it asked about an implied
 * relationship, which looks like the written one that it replaces.
 *
 * `isIssued` says whether MapleSpire gave this id to an item of this repository.
 */
export function idFromDslOr(
  bindingTable: (item: SzElement | SzRelationship) => string | undefined, isIssued: (id: string) => boolean,
): IdResolver {
  return (item) => {
    const written = item.properties[ID_PROPERTY]?.trim()
    const implied = 'linkedRelationshipId' in item && item.linkedRelationshipId
    const expected = implied ? undefined : bindingTable(item)
    if (written === undefined) return expected
    if (written === '') return undefined
    if (expected !== undefined && expected !== written) return { id: written, expected, reason: 'contradicted' }
    return isIssued(written) ? written : { id: written, reason: 'unknown id' }
  }
}

const STATIC_KINDS: ReadonlySet<string> = new Set<ElementKind>(['person', 'softwareSystem', 'container', 'component'])

export function buildSyncModel(workspace: SzWorkspace, resolve: IdResolver): SyncModel {
  const model: SyncModel = { elements: record(), relationships: record(), problems: [], leftOut: [], unread: [] }
  // The warnings on views and styles hide no item.
  model.unread = workspace.warnings.filter((warning) => warning.startsWith('model: '))
  const idsOf = (has: (kind: SzElementKind) => boolean) =>
    new Set(workspace.elements.filter(({ kind }) => has(kind)).map(({ id }) => id))
  const isStatic = idsOf((kind) => STATIC_KINDS.has(kind))
  const needsId = idsOf((kind) => STATIC_KINDS.has(kind) || kind === 'customElement')

  // Every id is known before the first item is placed: a duplicate condemns all
  // of its carriers, not the ones that come after the first.
  const ids = new Map<string, string | undefined>()
  const carriers = new Map<string, number>()
  const doubts = new Map<string, DoubtfulId>()
  for (const item of [...workspace.elements, ...workspace.relationships]) {
    const resolved = resolve(item) || undefined
    const id = typeof resolved === 'object' ? resolved.id : resolved
    if (typeof resolved === 'object') doubts.set(item.id, resolved)
    ids.set(item.id, id)
    const implied = 'linkedRelationshipId' in item && item.linkedRelationshipId
    if (id !== undefined && !implied) carriers.set(id, (carriers.get(id) ?? 0) + 1)
  }

  /** The id under which `item` enters the model, or undefined once reported. */
  const accept = (item: SzElement | SzRelationship, needs: string[]): string | undefined => {
    const id = ids.get(item.id)
    const doubt = doubts.get(item.id)
    const reason = id === undefined ? 'unresolved'
      : doubt ? doubt.reason
      : carriers.get(id)! > 1 ? 'duplicate'
        : needs.some((needed) => !accepted.has(needed)) ? 'depends on another problem' : undefined
    if (reason === undefined) return id
    model.problems.push({
      itemId: item.id, ...(id === undefined ? {} : { id }), ...(doubt?.expected === undefined ? {} : { expected: doubt.expected }), reason,
    })
    return undefined
  }
  const accepted = new Set<string>()
  const names = new Map(workspace.elements.map(({ id, name }) => [id, name]))
  // An instance has no name of its own.
  for (const { id, name, instanceOfId } of workspace.elements) if (!name && instanceOfId) names.set(id, names.get(instanceOfId) ?? '')
  const titleOf = (item: SzElement | SzRelationship) =>
    ('kind' in item ? names.get(item.id)! : `${names.get(item.sourceId) ?? '?'} → ${names.get(item.destinationId) ?? '?'}`)
  const leaveOut = (what: LeftOut['what'], itemId: string, label: string, mustHaveId = false) => {
    const id = ids.get(itemId)
    model.leftOut.push({ what, itemId, label, ...(id === undefined ? {} : { id }) })
    const doubt = doubts.get(itemId)
    if (doubt) model.problems.push({ itemId, ...doubt })
    else if (mustHaveId && id === undefined) model.problems.push({ itemId, reason: 'unresolved' })
  }
  const leaveOutPerspectives = (item: SzElement | SzRelationship) => {
    for (const { name } of item.perspectives) model.leftOut.push({ what: 'perspective', itemId: item.id, label: `${titleOf(item)} · ${name}` })
  }

  // `parseWorkspaceJson` lists a parent before its children.
  for (const element of workspace.elements) {
    if (element.group) model.leftOut.push({ what: 'group', itemId: element.id, label: element.group })
    leaveOutPerspectives(element)
    if (!isStatic.has(element.id)) {
      leaveOut(element.kind, element.id, titleOf(element), needsId.has(element.id))
      continue
    }
    const id = accept(element, element.parentId === undefined ? [] : [element.parentId])
    if (id === undefined) continue
    accepted.add(element.id)
    model.elements[id] = {
      type: element.kind as ElementKind,
      name: element.rawName ?? element.name,
      ...(element.parentId === undefined ? {} : { parentId: ids.get(element.parentId)! }),
      ...fields(element),
    }
  }

  for (const relationship of workspace.relationships) {
    const { sourceId, destinationId, description, interactionStyle } = relationship
    const title = titleOf(relationship), label = description ? `${title} · ${description}` : title
    leaveOutPerspectives(relationship)
    if (interactionStyle) model.leftOut.push({ what: 'interactionStyle', itemId: relationship.id, label: `${title} · ${interactionStyle}` })
    if (relationship.linkedRelationshipId) leaveOut('impliedRelationship', relationship.id, label)
    else if (!isStatic.has(sourceId) || !isStatic.has(destinationId)) {
      leaveOut('relationship', relationship.id, label, needsId.has(sourceId) && needsId.has(destinationId))
    } else {
      const id = accept(relationship, [sourceId, destinationId])
      if (id === undefined) continue
      model.relationships[id] = { sourceId: ids.get(sourceId)!, targetId: ids.get(destinationId)!, ...fields(relationship) }
    }
  }
  for (const { key, title } of workspace.views) model.leftOut.push({ what: 'view', itemId: key, label: title ?? key })
  return model
}

/**
 * Whether the item `id`, present in an earlier `SyncModel`, has left the repository.
 *
 * Not when something still carries the id, not while the id of an item is missing
 * or was never given (it could be this one), and not when part of the JSON was
 * not read. A caller that gives new items an id gets an answer at once. A
 * relationship that is no longer written is deleted, even if another one still
 * implies it.
 *
 * `files` is the text of every DSL file of the repository, included or not: an
 * id that is still written there, in a comment, in another workspace or in a
 * file that nothing includes any more, is for the user to decide about.
 */
export function isDeleted(id: string, now: SyncModel, files: Iterable<string>): boolean {
  for (const text of files) if (text.includes(id)) return false
  if (Object.hasOwn(now.elements, id) || Object.hasOwn(now.relationships, id)) return false
  return ![...now.problems, ...now.leftOut].some((item) => item.id === id)
    && !now.problems.some(({ id: carried, expected, reason }) =>
      carried === undefined || reason === 'unknown id' || expected === id)
    && now.unread.length === 0
}

/**
 * What two versions of an item are compared on. An outer space is never a change:
 * the import trims names and the official parser does not, so `"Shop "` would
 * read as a rename of `"Shop"`. The model itself keeps the text as written, for
 * whoever writes it back.
 */
export function comparable<T extends SyncElement | SyncRelationship>(item: T): T {
  const trimmed: T = { ...item }
  for (const key of ['name', 'description', 'technology', 'url'] as const) {
    const fields: Partial<Record<typeof key, string>> = trimmed
    const text = fields[key]?.trim()
    if (text === undefined) continue
    if (text === '' && key !== 'name') delete fields[key]
    else fields[key] = text
  }
  return trimmed
}

function fields(item: SzElement | SzRelationship): SyncFields {
  const properties = record<string>()
  for (const key of Object.keys(item.properties).sort()) {
    if (key !== ID_PROPERTY && key !== DSL_IDENTIFIER_PROPERTY) properties[key] = item.properties[key]
  }
  return {
    ...(item.description ? { description: item.description } : {}),
    ...(item.technology ? { technology: item.technology } : {}),
    ...(item.url ? { url: item.url } : {}),
    tags: item.tags,
    properties,
  }
}

/** Ids and property names come from a file: `__proto__` must be a key like another. */
const record = <T>(): Record<string, T> => Object.create(null) as Record<string, T>
