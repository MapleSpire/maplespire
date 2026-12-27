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
 * Finds which statement of the DSL declares each element and relationship.
 *
 * Nothing here works out what the DSL means. `markWorkspace` writes a property
 * holding `file:line` on every declaration, in a COPY of the files; the official
 * parser reads that copy; `locateItems` reads the property back from its JSON.
 * The copy is only ever parsed: what is written to Git is an edit of the
 * original tree.
 *
 * What cannot be linked with certainty is reported as not editable. The whole
 * workspace is refused when the copy does not give the same JSON, marks aside,
 * and when it holds a line that the official parser may read otherwise than the
 * tree does: an unknown word is a reason to refuse, not something to skip.
 */

import { dslQuote } from '../cst/quote'
import { includedPaths, type DslSource } from '../cst/source'
import type { DslToken } from '../cst/lexer'
import { foldCase, parseDsl, printDsl, type DslNode, type DslStatement, type DslTree } from '../cst/tree'
import { parseWorkspaceJson } from '../json/parse'
import type { SzElementKind } from '../json/types'

/** Reserved: a workspace whose own JSON holds this prefix is refused. */
const MARK_PREFIX = 'maplespire.at.'

/** A value of the statement may still hold a constant, `"${ORG} buyer"`: its raw text tells. */
export interface DslLocation {
  file: string
  statement: DslStatement
}

interface Mark extends DslLocation {
  name: string
  value: string
  /** The keyword of what it declares, `->` for a relationship. */
  type: string
  /** Why an item that carries this mark is not fully described by the statement. */
  because?: 'amended' | 'archetype'
}

export interface MarkedWorkspace {
  editable: true
  /** The changed files, to be laid over a copy of the repository. */
  copies: Map<string, string>
  /** The original trees of the files that were read for the model. */
  trees: Map<string, DslTree>
  marks: Map<string, Mark>
}

export interface NotEditable {
  editable: false
  reasons: string[]
}

export type UnlinkedReason =
  /** Deployment is left alone: neither its nodes nor their relationships are marked. */
  | 'deployment'
  /** No marked statement created it: an archetype, or a text block that cannot take a mark. */
  | 'undeclared'
  /** Several statements make it what it is: `!element x`, or a body kept in an included file. */
  | 'amended'
  /** `archetypes { container { … } }` gives it values that its statement does not show. */
  | 'archetype'
  /** One statement makes several items: a file included twice, `this -> x` in `!elements`. */
  | 'shared'

export interface LocatedWorkspace {
  editable: true
  /** By the id of the item in the official parser's JSON. */
  located: Map<string, DslLocation>
  /** The rest: every element, and every relationship that is written (not implied). */
  unlinked: Map<string, UnlinkedReason>
}

/**
 * `skipped`: declares nothing, but the files it includes must be sound too.
 * `entries`: the same, for the names and values of `properties` and `perspectives`.
 */
type Scope = 'root' | 'workspace' | 'model' | 'deployment' | 'archetypes' | 'skipped' | 'entries'

interface Place {
  file: string
  scope: Scope
  /** The files being read, outermost first. */
  including: string[]
  /** The item whose block this is. */
  owner?: Mark
  /** Directly in `model` or in a group, where no item is there to describe. */
  itemless?: boolean
}

const ELEMENTS = new Set(['person', 'softwaresystem', 'container', 'component', 'element'])
const AMENDS = new Set(['!element', '!elements', '!relationship', '!relationships'])
/** Blocks of names and values. The official parser opens them even without a `{`. */
const SKIPPED = new Set(['properties', 'perspectives'])
/** What describes the item whose block it is in. */
const FIELDS = new Set(['description', 'technology', 'tag', 'tags', 'url', 'metadata', ...SKIPPED])
/** An archetype of this name would change what `markWorkspace` takes the keyword for. */
const KEYWORDS = new Set([...ELEMENTS, ...AMENDS, ...FIELDS, 'group', 'archetypes', 'deploymentenvironment', '!include'])

/** What an unnamed archetype gives default values to. Any other word is a named archetype, of a type to look up. */
const TYPES = new Set([...ELEMENTS, '->', 'group', 'deploymentnode', 'infrastructurenode'])
/** Written in the model through `!element`, on a deployment environment or node. */
const DEPLOYED = new Set([
  'deploymentenvironment', 'deploymentgroup', 'deploymentnode', 'infrastructurenode', 'containerinstance', 'softwaresysteminstance', 'instanceof', 'healthcheck',
])
const CONSTANTS = new Set(['!const', '!constant', '!var'])
/** What else the model may hold. `{` is a statement of the tree, which the official parser refuses there. */
const HARMLESS = new Set([
  ...CONSTANTS, '{', '!identifiers', '!impliedrelationships', '!docs', '!adrs', '!decisions', '!script', '!plugin', '!components',
])

const CONSTANT = /\$\{[^}]*\}/
/** Whether `raw` is the word `extends`, or its constants can make it so. */
const canBeExtends = (raw: string) =>
  raw === 'extends' || (CONSTANT.test(raw) && raw.split(CONSTANT).every((part) => 'extends'.includes(part)))

/** `a --https-> b` or `--https-> b`: a relationship of a named archetype. */
const isArchetypeArrow = (args: DslToken[]) => args.slice(0, 2).some(({ raw }) => /^--.*->$/.test(raw))

export function markWorkspace(root: string, source: DslSource): MarkedWorkspace | NotEditable {
  const reasons: string[] = []
  const trees = new Map<string, DslTree>()
  const marks = new Map<string, Mark>()
  const markOf = new Map<DslStatement, Mark>()
  const walked = new Set<string>()
  /** The keywords that have a default archetype, `->` included. */
  const inherits = new Set<string>()
  /** The named archetypes, as a statement or a relationship writes them. */
  const archetypes = new Set<string>()

  const mark = (file: string, statement: DslStatement, type: string, because?: Mark['because']): Mark => {
    const known = markOf.get(statement)
    if (known) return known
    const made = { name: `${MARK_PREFIX}${marks.size}`, value: `${file}:${statement.line}`, file, statement, type, because }
    markOf.set(statement, made)
    marks.set(made.name, made)
    return made
  }

  const visitFile = (file: string, { scope, including, owner, itemless }: Place) => {
    if (including.includes(file)) return void reasons.push(`${file}: includes itself`)
    // A second reading finds nothing new, and files that include each other twice would take for ever.
    const key = JSON.stringify([file, scope, owner?.name, itemless])
    if (walked.has(key)) return
    walked.add(key)
    let tree = trees.get(file)
    if (!tree) {
      let text: string | undefined
      try {
        text = source.read(file)
      } catch (error) {
        if (!(error instanceof TypeError)) throw error
        return void reasons.push(`${file}: not UTF-8`)
      }
      if (text === undefined) return void reasons.push(`${file}: not found`)
      tree = parseDsl(text)
      trees.set(file, tree)
      for (const { line, message } of tree.problems) reasons.push(`${file}:${line}: ${message}`)
    }
    visit(tree.nodes, { file, scope, including: [...including, file], owner, itemless })
  }

  const visit = (nodes: DslNode[], place: Place) => {
    const { file, scope, owner, itemless } = place
    for (const statement of nodes) {
      if (statement.kind !== 'statement') continue
      const { keyword, args, block, identifier } = statement
      const refuse = (why: string) => reasons.push(`${file}:${statement.line}: ${why}`)
      const into = (inner: Scope, item?: Mark, noItem = false) => {
        if (block) visit(block.nodes, { ...place, scope: SKIPPED.has(keyword) ? 'entries' : inner, owner: item, itemless: noItem })
      }
      const arrow = args[0]?.raw === '->' ? args.length >= 2 : args[1]?.raw === '->' && args.length >= 3

      // In any block: the constant can be the `}` that closes it.
      if (keyword.includes('${')) refuse('a constant stands for a keyword')
      // The tree would not see the block that this constant opens, nor the identifier that it sets apart.
      else if (CONSTANTS.has(keyword) && (block || ['{', '='].includes(args[2]?.raw.split(CONSTANT).join('')))) refuse('a constant stands for `{` or `=`')
      // Each of the two can hide the other: the braces of the tree then balance, in the wrong places.
      else if (scope === 'entries' && block) refuse('a property whose value is `{`')
      else if (scope !== 'entries' && SKIPPED.has(keyword) && !block && !arrow) refuse(`${keyword} without {`)
      else if (keyword === '!include') {
        const target = args[1]?.raw ?? ''
        const paths = target.includes('${') || /^https?:/i.test(target) ? undefined : includedPaths(file, target, source)
        if (paths) for (const path of paths) visitFile(path, place)
        else refuse('!include of a constant, a URL, or a file outside the repository')
      } else if (scope === 'root') {
        if (keyword !== 'workspace') continue
        // Elements would then come from two workspaces, each redefining the other's.
        if (args.length > 2 && canBeExtends(args[1].raw)) refuse('workspace extends')
        else into('workspace')
      } else if (scope === 'workspace') {
        into(keyword === 'model' ? 'model' : 'skipped', undefined, true)
      } else if (scope === 'archetypes') {
        const name = identifier && foldCase(identifier.raw)
        if (name === undefined) {
          if (TYPES.has(keyword)) inherits.add(keyword)
          else refuse('a default archetype that comes from a named one')
        } else if (KEYWORDS.has(name) || name.includes('${')) refuse('an archetype takes the name of a keyword')
        else archetypes.add(name)
        into('skipped')
      } else if (arrow && scope === 'model') {
        // First, as in the official parser: `url -> db` starts with an identifier.
        into('model', mark(file, statement, '->'))
      } else if (AMENDS.has(keyword) && scope !== 'skipped' && scope !== 'entries') {
        // Without a block, `!element` still moves the element to the group it is in.
        const amended = block || keyword === '!element' ? mark(file, statement, keyword, 'amended') : undefined
        into('model', amended)
      } else if (scope === 'skipped' || scope === 'entries' || FIELDS.has(keyword) || (keyword === 'group' && !block)) {
        if (itemless && scope === 'model' && FIELDS.has(keyword) && !SKIPPED.has(keyword)) refuse(`${keyword} describes no item`)
        // Another item, or another workspace, may include the same body.
        if (owner && owner.file !== file) owner.because = 'amended'
        into('skipped', owner)
      } else if (keyword === 'archetypes') into('archetypes')
      else if (DEPLOYED.has(keyword) || scope === 'deployment') into('deployment')
      else if (keyword === 'group') into('model', undefined, true)
      else if (ELEMENTS.has(keyword)) into('model', mark(file, statement, keyword))
      else if (archetypes.has(keyword) || HARMLESS.has(keyword) || isArchetypeArrow(args)) into('model')
      else refuse(`unknown statement ${keyword}`)
    }
  }
  visitFile(root, { file: root, scope: 'root', including: [] })
  for (const made of marks.values()) if (inherits.has(made.type)) made.because ??= 'archetype'

  const copies = new Map<string, string>()
  for (const [file, tree] of trees) {
    const text = printDsl({ ...tree, nodes: markNodes(tree.nodes, (statement) => {
      const made = markOf.get(statement)
      if (!made) return undefined
      const value = dslQuote(made.value)
      if (value === undefined) reasons.push(`${file}: the DSL cannot spell this file name`)
      return `properties {\n${made.name} ${value}\n}\n`
    }) })
    if (text !== printDsl(tree)) copies.set(file, text)
  }
  return reasons.length > 0 ? { editable: false, reasons } : { editable: true, copies, trees, marks }
}

/** The same nodes with the block given by `propertiesOf` first in each statement. */
function markNodes(nodes: DslNode[], propertiesOf: (statement: DslStatement) => string | undefined): DslNode[] {
  return nodes.map((node) => {
    if (node.kind !== 'statement') return node
    const block = node.block && { ...node.block, nodes: markNodes(node.block.nodes, propertiesOf) }
    const properties = propertiesOf(node)
    if (properties === undefined) return { ...node, block }

    let pieces = node.pieces
    let suffix = ''
    if (!block) {
      const at = pieces.findLastIndex((piece) => piece.kind === 'token')
      const last = pieces[at]
      let text = last.text
      if (last.kind === 'token' && last.style === 'textBlock') {
        // Nothing may follow a text block on its line, so it becomes a string.
        if (/\\"|\\$/.test(last.raw)) return node
        text = `"${last.raw.replaceAll('"', '\\"').replaceAll('\n', '\\n')}"`
      }
      pieces = [...pieces.slice(0, at), { kind: 'trivia', text: `${text} {` }, ...pieces.slice(at + 1)]
      suffix = '}\n'
    }
    const newline = /[\r\n]$/.test(pieces[pieces.length - 1].text) ? '' : '\n'
    return { ...node, block, pieces: [...pieces, { kind: 'trivia', text: `${newline}${properties}${suffix}` }] }
  })
}

const DEPLOYMENT: ReadonlySet<SzElementKind> = new Set<SzElementKind>([
  'deploymentNode', 'infrastructureNode', 'containerInstance', 'softwareSystemInstance',
])

/**
 * `originalJson` and `markedJson` are the official parser's output for the
 * repository as it is and for the marked copy.
 */
export function locateItems(
  workspace: MarkedWorkspace, originalJson: string, markedJson: string,
): LocatedWorkspace | NotEditable {
  const refuse = (reason: string): NotEditable => ({ editable: false, reasons: [reason] })
  if (originalJson.includes(MARK_PREFIX)) return refuse(`the workspace already uses ${MARK_PREFIX}*`)
  const marked = JSON.parse(markedJson) as { error?: string; model?: unknown }
  if (marked.error !== undefined) return refuse(`the official parser refuses the marked copy: ${marked.error}`)

  const marksOf = new Map<string, Mark[]>()
  const itemsOf = new Map<Mark, number>()
  for (const { id, name, value } of takeMarks(marked.model)) {
    const mark = workspace.marks.get(name)
    if (!mark || mark.value !== value) return refuse(`unknown mark ${name}`)
    marksOf.set(id, [...(marksOf.get(id) ?? []), mark])
    itemsOf.set(mark, (itemsOf.get(mark) ?? 0) + 1)
  }
  if (canonical(marked) !== canonical(JSON.parse(originalJson))) return refuse('the marks change what the official parser reads')

  const located = new Map<string, DslLocation>()
  const unlinked = new Map<string, UnlinkedReason>()
  const place = (id: string, deployment: boolean) => {
    const marks = marksOf.get(id) ?? []
    if (deployment) unlinked.set(id, 'deployment')
    else if (marks.length === 0) unlinked.set(id, 'undeclared')
    else if (marks.length > 1) unlinked.set(id, 'amended')
    else if (marks[0].because) unlinked.set(id, marks[0].because)
    else if (itemsOf.get(marks[0])! > 1) unlinked.set(id, 'shared')
    else located.set(id, { file: marks[0].file, statement: marks[0].statement })
  }
  const { elements, relationships } = parseWorkspaceJson(originalJson)
  const deployed = new Set(elements.filter(({ kind }) => DEPLOYMENT.has(kind)).map(({ id }) => id))
  for (const { id } of elements) place(id, deployed.has(id))
  for (const { id, sourceId, destinationId, linkedRelationshipId } of relationships) {
    // An implied relationship is written nowhere.
    if (!linkedRelationshipId) place(id, deployed.has(sourceId) || deployed.has(destinationId))
  }
  return { editable: true, located, unlinked }
}

/** Removes the marks from the items of the model, and only there: a mark that
 *  lands anywhere else must show up as a difference. */
function takeMarks(node: unknown): Array<{ id: string; name: string; value: unknown }> {
  if (typeof node !== 'object' || node === null) return []
  const { id, properties } = node as { id?: unknown; properties?: Record<string, unknown> }
  const found: Array<{ id: string; name: string; value: unknown }> = []
  if (typeof id === 'string' && properties) {
    for (const name of Object.keys(properties)) {
      if (!name.startsWith(MARK_PREFIX)) continue
      found.push({ id, name, value: properties[name] })
      delete properties[name]
    }
  }
  return found.concat(Object.values(node).flatMap(takeMarks))
}

/** Key order means nothing in JSON, and an empty `properties` is an absent one. */
function canonical(value: unknown): string {
  return JSON.stringify(value, (key, node: unknown) => {
    if (typeof node !== 'object' || node === null || Array.isArray(node)) return node
    if (key === 'properties' && Object.keys(node).length === 0) return undefined
    return Object.fromEntries(Object.entries(node).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
  })
}
