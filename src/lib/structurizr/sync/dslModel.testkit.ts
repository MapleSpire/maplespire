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

import type { SzElement, SzRelationship, SzWorkspace } from '../json/types'
import type { ElementKind } from '../types'

/**
 * The part of a model that the DSL owns, keyed by NAMES, for the differential
 * tests only: both sides of such a test read the same text, so a name is enough.
 *
 * Never compare two versions of a repository on these keys. Renaming a system
 * changes the key of everything inside it, which reads as all of it removed and
 * created again. `syncModel.ts` is the model for that; it is keyed by id.
 */
export interface DslModel {
  elements: Record<string, DslElement>
  relationships: Record<string, DslRelationship>
}

export interface DslElement {
  type: ElementKind
  name: string
  parentId?: string
  description?: string
  technology?: string
  url?: string
  /** Author tags, in DSL order. */
  tags: string[]
  properties: Record<string, string>
}

export interface DslRelationship {
  sourceId: string
  targetId: string
  description?: string
  technology?: string
  url?: string
  tags: string[]
  properties: Record<string, string>
}

/** Added by the parser to every item, so writing one by hand changes nothing. */
const DEFAULT_TAGS: Record<ElementKind | 'relationship', readonly string[]> = {
  person: ['Element', 'Person'],
  softwareSystem: ['Element', 'Software System'],
  container: ['Element', 'Container'],
  component: ['Element', 'Component'],
  relationship: ['Relationship'],
}

export function authorTags(kind: ElementKind | 'relationship', tags: string[]): string[] {
  return tags.filter((tag) => !DEFAULT_TAGS[kind].includes(tag))
}

const STATIC_KINDS: ReadonlySet<string> = new Set<ElementKind>(['person', 'softwareSystem', 'container', 'component'])

/**
 * Natural keys. The official parser refuses two siblings with the same type and
 * name, and two relationships with the same ends and description, so within one
 * workspace these are unique without a rank.
 */
export function elementKey(type: ElementKind, name: string, parentKey?: string): string {
  return `${parentKey ? `${parentKey}/` : ''}${type}:${encodeURIComponent(name)}`
}

export function relationshipKey(sourceKey: string, targetKey: string, description?: string): string {
  return `${sourceKey} -> ${targetKey} #${encodeURIComponent(description ?? '')}`
}

/** `maplespire.*` facts have their own fields, `structurizr.*` is parser output. */
export function modelProperties(properties: Record<string, string>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(properties)
      .filter(([key]) => !key.startsWith('structurizr.') && !key.startsWith('maplespire.'))
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  )
}

/** Projects the official parser's JSON. Deployment and custom elements have no
 *  counterpart in the model, nor do the relationships that touch them. */
export function projectSzWorkspace(workspace: SzWorkspace): DslModel {
  const byId = new Map(workspace.elements.map((element) => [element.id, element]))
  const keys = new Map<string, string>()
  const keyOf = (element: SzElement): string => {
    let key = keys.get(element.id)
    if (key === undefined) {
      const parent = element.parentId ? byId.get(element.parentId) : undefined
      key = elementKey(element.kind as ElementKind, element.rawName ?? element.name, parent && keyOf(parent))
      keys.set(element.id, key)
    }
    return key
  }

  const model: DslModel = { elements: {}, relationships: {} }
  for (const element of workspace.elements) {
    if (!STATIC_KINDS.has(element.kind)) continue
    const parent = element.parentId ? byId.get(element.parentId) : undefined
    put(model.elements, keyOf(element), {
      type: element.kind as ElementKind,
      name: element.rawName ?? element.name,
      ...(parent ? { parentId: keyOf(parent) } : {}),
      ...sharedFields(element, element.kind as ElementKind),
    })
  }
  for (const relationship of workspace.relationships) {
    // Implied relationships are derived from the written ones.
    if (relationship.linkedRelationshipId) continue
    const source = byId.get(relationship.sourceId)
    const target = byId.get(relationship.destinationId)
    if (!source || !target || !STATIC_KINDS.has(source.kind) || !STATIC_KINDS.has(target.kind)) continue
    put(model.relationships, relationshipKey(keyOf(source), keyOf(target), relationship.description), {
      sourceId: keyOf(source),
      targetId: keyOf(target),
      ...sharedFields(relationship, 'relationship'),
    })
  }
  return model
}

function sharedFields(item: SzElement | SzRelationship, kind: ElementKind | 'relationship') {
  return {
    ...(item.description ? { description: item.description } : {}),
    ...(item.technology ? { technology: item.technology } : {}),
    ...(item.url ? { url: item.url } : {}),
    tags: authorTags(kind, item.tags),
    properties: modelProperties(item.properties),
  }
}

/** Two items under one key would silently become one: that is a lost element. */
export function put<T>(record: Record<string, T>, key: string, value: T): void {
  if (Object.hasOwn(record, key)) throw new Error(`Duplicate key in the DSL model: ${key}`)
  record[key] = value
}
