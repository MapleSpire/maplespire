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

import type { ElementKind } from '../types'
import { unescapeDsl, type DslToken } from '../cst/lexer'
import { includedPaths, type DslSource } from '../cst/source'
import { parseDsl, type DslNode, type DslStatement, type DslTree } from '../cst/tree'
import { authorTags, elementKey, modelProperties, put, relationshipKey, type DslModel } from './dslModel.testkit'

/**
 * TEST ORACLE. Reads the model out of the lossless tree, only to compare it with
 * what the official parser reads: that is what tests the tree.
 *
 * It repeats part of that parser's semantics, so nothing that ships may use it.
 * To know which statement declares an element, use `locate.ts`, where the official
 * parser gives the answer. It never guesses: anything it does not understand goes
 * to `unsupported`, and `model` is then not to be trusted.
 */
export interface DslProjection {
  model: DslModel
  unsupported: string[]
  /** Every file read, the root first. A shared file appears once. */
  files: Map<string, DslTree>
}

interface Item {
  /** Lower-cased identifier path, since identifiers ignore case. */
  id: string
  key: string
  /** Custom elements can be referenced but are not in the model. */
  kind: ElementKind | 'custom'
  parent?: Item
  target?: Fields
}

interface Fields {
  description?: string
  technology?: string
  url?: string
  tags: string[]
  properties: Record<string, string>
}

type Scope =
  | { in: 'root' | 'workspace' | 'model' }
  | { in: 'element'; item: Item; group: boolean }
  | { in: 'relationship'; target: Fields }
  | { in: 'properties'; target: Fields }
  /** Views, deployment…: no static element, but the parser runs the directives. */
  | { in: 'skipped' }

const CHILD_KINDS: Record<string, { kind: ElementKind; parent?: ElementKind }> = {
  person: { kind: 'person' },
  softwaresystem: { kind: 'softwareSystem' },
  container: { kind: 'container', parent: 'softwareSystem' },
  component: { kind: 'component', parent: 'container' },
}

/** Known, and without effect on the model compared here, unless a directive
 *  inside reaches out of the block: see the `skipped` scope. */
const IGNORED: Record<string, ReadonlySet<string>> = {
  workspace: new Set(['name', 'description', 'properties', 'views', 'configuration', '!docs', '!adrs', '!decisions', '!impliedrelationships', 'impliedrelationships']),
  model: new Set(['properties', 'deploymentenvironment', '!impliedrelationships', 'impliedrelationships']),
  element: new Set(['perspectives', '!docs', '!adrs', '!decisions']),
  relationship: new Set(['perspectives']),
}

const HARMLESS_DIRECTIVES: ReadonlySet<string> = new Set(['!docs', '!adrs', '!decisions'])

export function projectDsl(rootPath: string, source: DslSource): DslProjection {
  return new Projector(source).run(rootPath)
}

class Projector {
  private readonly model: DslModel = { elements: {}, relationships: {} }
  private readonly unsupported: string[] = []
  private readonly files = new Map<string, DslTree>()
  private readonly items = new Map<string, Item>()
  private readonly constants = new Map<string, string>()
  private hierarchical = false
  private anonymous = 0

  private readonly source: DslSource

  constructor(source: DslSource) {
    this.source = source
  }

  run(rootPath: string): DslProjection {
    this.file(rootPath, { in: 'root' }, [])
    return { model: this.model, unsupported: this.unsupported, files: this.files }
  }

  private file(path: string, scope: Scope, including: string[]): void {
    if (including.includes(path)) {
      this.unsupported.push(`${path}: includes itself`)
      return
    }
    let tree = this.files.get(path)
    if (!tree) {
      const text = this.source.read(path)
      if (text === undefined) {
        this.unsupported.push(`${path}: not found`)
        return
      }
      tree = parseDsl(text)
      this.files.set(path, tree)
      for (const p of tree.problems) this.unsupported.push(`${path}:${p.line}: ${p.message}`)
    }
    this.nodes(tree.nodes, scope, [...including, path])
  }

  private nodes(nodes: DslNode[], scope: Scope, files: string[]): void {
    for (const node of nodes) if (node.kind === 'statement') this.statement(node, scope, files)
  }

  private statement(statement: DslStatement, scope: Scope, files: string[]): void {
    const path = files[files.length - 1]
    const { keyword } = statement
    const args = statement.args.map((token) => this.value(token))
    const refuse = (why: string) => this.unsupported.push(`${path}:${statement.line}: ${why}`)
    const into = (inner: Scope) => {
      if (statement.block) this.nodes(statement.block.nodes, inner, files)
    }

    if (scope.in === 'properties') {
      if (args.length === 2 && !statement.block && !statement.identifier) scope.target.properties[args[0]] = args[1]
      else refuse('malformed property')
      return
    }
    if (keyword === '!include') return this.include(args, path, scope, files, refuse)
    if (keyword === '!const' || keyword === '!var') {
      if (args.length === 3) this.constants.set(args[1], args[2])
      else refuse(`malformed ${keyword}`)
      return
    }
    if (keyword === '!identifiers' && (scope.in === 'workspace' || scope.in === 'model')) {
      this.hierarchical = args[1]?.toLowerCase() === 'hierarchical'
      return
    }
    if (IGNORED[scope.in]?.has(keyword)) return into({ in: 'skipped' })
    if (scope.in === 'skipped') {
      // `!element` in a deployment node changes the model.
      if (keyword.startsWith('!') && !HARMLESS_DIRECTIVES.has(keyword)) refuse(`${keyword} in a block that is not read`)
      return into(scope)
    }

    if (scope.in === 'root' && keyword === 'workspace') {
      if (args[1]?.toLowerCase() === 'extends') return void refuse('workspace extends')
      return into({ in: 'workspace' })
    }
    if (scope.in === 'workspace' && keyword === 'model') return into({ in: 'model' })

    if (scope.in === 'model' || scope.in === 'element') {
      const implicit = args[0] === '->'
      if (args[1] === '->' || (implicit && scope.in === 'element')) {
        return this.relationship(implicit ? ['', ...args] : args, statement, scope, files, refuse)
      }
      if (keyword === 'group' && statement.block && !(scope.in === 'element' && scope.item.kind === 'component')) {
        return into(scope.in === 'element' ? { ...scope, group: true } : scope)
      }
      const child = Object.hasOwn(CHILD_KINDS, keyword) ? CHILD_KINDS[keyword] : undefined
      const parent = scope.in === 'element' ? scope.item : undefined
      if (child && child.parent === parent?.kind) {
        return this.element(child.kind, args.slice(1), statement, parent, files, refuse)
      }
      if (scope.in === 'model' && keyword === 'element') {
        const item = this.register(statement, undefined, 'custom', `custom:${encodeURIComponent(args[1] ?? '')}`)
        return into({ in: 'element', item, group: false })
      }
    }
    if (scope.in === 'element' && !scope.group) {
      if (keyword === 'group' && !statement.block) return
      if (scope.item.kind === 'custom' && !statement.block) return
      if (keyword === 'description' || keyword === 'technology') {
        if (args.length !== 2 || !scope.item.target) return void refuse(`malformed ${keyword}`)
        scope.item.target[keyword] = args[1]
        return
      }
    }
    const target = scope.in === 'relationship' ? scope.target : scope.in === 'element' && !scope.group ? scope.item.target : undefined
    if (target) {
      if (keyword === 'tags' || keyword === 'tag') return addTags(target, args.slice(1))
      if (keyword === 'properties') return into({ in: 'properties', target })
      if (keyword === 'url' && args.length === 2) {
        target.url = args[1]
        return
      }
    }
    refuse(`"${args[0]}" in ${scope.in}`)
  }

  private element(
    kind: ElementKind, values: string[], statement: DslStatement, parent: Item | undefined,
    files: string[], refuse: (why: string) => void,
  ): void {
    const hasTechnology = kind === 'container' || kind === 'component'
    if (values.length < 1 || values.length > (hasTechnology ? 4 : 3)) return refuse(`malformed ${kind}`)
    const [name, description, ...rest] = values
    const technology = hasTechnology ? rest.shift() : undefined
    const target: Fields = { description, technology, tags: [], properties: {} }
    addTags(target, rest)
    const item = this.register(statement, parent, kind, elementKey(kind, name, parent?.key))
    item.target = target
    if (statement.block) this.nodes(statement.block.nodes, { in: 'element', item, group: false }, files)
    put(this.model.elements, item.key, { type: kind, name, ...(parent ? { parentId: parent.key } : {}), ...clean(target, kind) })
  }

  private register(statement: DslStatement, parent: Item | undefined, kind: Item['kind'], key: string): Item {
    // An element without an identifier still scopes its children.
    const own = statement.identifier ? this.value(statement.identifier).toLowerCase() : `?${++this.anonymous}`
    const item: Item = { id: this.hierarchical && parent ? `${parent.id}.${own}` : own, key, kind, parent }
    this.items.set(item.id, item)
    return item
  }

  private relationship(
    args: string[], statement: DslStatement, scope: Scope, files: string[], refuse: (why: string) => void,
  ): void {
    if (args.length < 3 || args.length > 6) return refuse('malformed relationship')
    const [from, , to, description, technology, tags] = args
    const source = from === '' && scope.in === 'element' ? scope.item : this.resolve(from, scope)
    const destination = this.resolve(to, scope)
    if (!source || !destination) return refuse(`unknown element in "${from} -> ${to}"`)
    const target: Fields = { description, technology, tags: [], properties: {} }
    if (tags !== undefined) addTags(target, [tags])
    if (statement.block) this.nodes(statement.block.nodes, { in: 'relationship', target }, files)
    if (source.kind === 'custom' || destination.kind === 'custom') return
    put(this.model.relationships, relationshipKey(source.key, destination.key, description), {
      sourceId: source.key, targetId: destination.key, ...clean(target, 'relationship'),
    })
  }

  private resolve(identifier: string, scope: Scope): Item | undefined {
    const id = identifier.toLowerCase()
    if (this.hierarchical && scope.in === 'element') {
      for (let item: Item | undefined = scope.item; item; item = item.parent) {
        const found = this.items.get(`${item.id}.${id}`)
        if (found) return found
      }
    }
    return this.items.get(id) ?? (id === 'this' && scope.in === 'element' ? scope.item : undefined)
  }

  private include(args: string[], from: string, scope: Scope, files: string[], refuse: (why: string) => void): void {
    if (args.length !== 2) return refuse('malformed !include')
    if (/^https?:/i.test(args[1])) return refuse('!include of a URL')
    const paths = includedPaths(from, args[1], this.source)
    if (!paths) return refuse('!include outside the repository')
    for (const path of paths) this.file(path, scope, files)
  }

  /**
   * `${NAME}` outside the known constants stays as written, like the parser does
   * once environment variables are switched off. The names are those of the
   * original token, replaced one after the other and before the escapes are read,
   * so a constant can complete the name or the escape of what surrounds it.
   */
  private value(token: DslToken): string {
    let raw = token.raw
    for (const [whole, name] of token.raw.matchAll(/\$\{([a-zA-Z0-9-_.]+?)\}/g)) {
      const constant = this.constants.get(name)
      if (constant !== undefined) raw = raw.replaceAll(whole, () => constant)
    }
    return unescapeDsl(raw)
  }
}

function addTags(target: Fields, lists: string[]): void {
  for (const tag of lists.flatMap((list) => list.split(','))) {
    const name = tag.trim()
    if (name && !target.tags.includes(name)) target.tags.push(name)
  }
}

function clean({ description, technology, url, tags, properties }: Fields, kind: ElementKind | 'relationship') {
  return {
    ...(description ? { description } : {}),
    ...(technology ? { technology } : {}),
    ...(url ? { url } : {}),
    tags: authorTags(kind, tags),
    properties: modelProperties(properties),
  }
}
