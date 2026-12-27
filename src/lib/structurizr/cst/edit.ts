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
 * Rewrites the values of declarations in the text of one DSL file.
 *
 * Only the characters of a changed value move: comments, order, indentation and
 * line ends stay as they are. A value that cannot be written is refused, with
 * the reason, and the others are written.
 *
 * Nothing here proves that the file still means what it should. The caller has
 * the official parser read the result and compares.
 */

import type { DslToken } from './lexer'
import { dslQuote } from './quote'
import { parseDsl, type DslNode, type DslStatement } from './tree'

export type EditableField = 'name' | 'description' | 'technology' | 'tags' | 'url' | 'id'

export interface DslEdit {
  /** 1-based line of the declaration, as `DslStatement.line`. */
  line: number
  field: EditableField
  /** For `tags`, the author tags separated by commas. */
  value: string
}

export interface RefusedEdit {
  edit: DslEdit
  reason:
    /** No statement starts on this line, or it declares nothing editable. */
    | 'no declaration'
    /** The DSL has no such field for this kind of item. */
    | 'no such field'
    /** The value in place is, or contains, a constant: `${NAME}`. */
    | 'constant'
    /** The DSL has no spelling for the new value. */
    | 'unwritable value'
    /** The declaration ends with a text block, which nothing may follow. */
    | 'text block'
}

/** Where the DSL carries the MapleSpire id of an item. */
export const ID_PROPERTY = 'maplespire.id'

interface Splice {
  start: number
  end: number
  text: string
}

/** Positions of the optional values, after the ones that are always there. */
const POSITIONS: Record<string, Partial<Record<EditableField, number>>> = {
  person: { name: 1, description: 2, tags: 3 },
  softwaresystem: { name: 1, description: 2, tags: 3 },
  container: { name: 1, description: 2, technology: 3, tags: 4 },
  component: { name: 1, description: 2, technology: 3, tags: 4 },
}

function positionsOf({ args, keyword }: DslStatement): Partial<Record<EditableField, number>> | undefined {
  if (Object.hasOwn(POSITIONS, keyword)) return POSITIONS[keyword]
  const arrow = args.findIndex(({ raw }) => raw === '->')
  if (arrow !== 0 && arrow !== 1) return undefined
  return { description: arrow + 2, technology: arrow + 3, tags: arrow + 4 }
}

/** What a tag is compared on: the parser trims, and an empty tag is no tag. */
export const splitTags = (value: string): string[] => value.split(',').map((tag) => tag.trim()).filter(Boolean)

export function applyDslEdits(source: string, edits: readonly DslEdit[]): { text: string; refused: RefusedEdit[] } {
  const tree = parseDsl(source)
  const spans = spansOf(tree.nodes)
  const refused: RefusedEdit[] = []
  const splices: Splice[] = []
  const eol = /\r\n|\n|\r/.exec(source)?.[0] ?? '\n'
  const unit = indentUnit(tree.nodes, source, spans)

  const byLine = new Map<number, DslEdit[]>()
  for (const edit of edits) byLine.set(edit.line, [...(byLine.get(edit.line) ?? []), edit])

  for (const [line, wanted] of byLine) {
    const statement = statementAt(tree.nodes, line)
    const positions = statement && positionsOf(statement)
    if (!statement || !positions) {
      for (const edit of wanted) refused.push({ edit, reason: 'no declaration' })
      continue
    }
    const { args, block } = statement
    /** Lines to add in the block, which is created if there is none. */
    const added: string[] = []
    const properties: string[] = []
    /** Values to add after the last one, in order. */
    const appended: string[] = []
    const inBlock = (keyword: string) =>
      (block?.nodes ?? []).filter((node): node is DslStatement => node.kind === 'statement' && node.keyword === keyword)

    const replace = (token: DslToken, value: string): RefusedEdit['reason'] | undefined => {
      if (token.raw.includes('${')) return 'constant'
      const text = spell(value, token, source, eol)
      if (text === undefined) return 'unwritable value'
      if (text !== token.text) splices.push({ start: token.offset, end: token.offset + token.text.length, text })
      return undefined
    }

    /** Fills the next free position, else adds a line in the block. */
    const add = (field: EditableField, keyword: string, value: string): RefusedEdit['reason'] | undefined => {
      const text = dslQuote(value)
      if (text === undefined) return 'unwritable value'
      if (positions[field] === args.length + appended.length && args[args.length - 1].style !== 'textBlock') appended.push(text)
      else added.push(`${keyword} ${text}`)
      return undefined
    }

    const write = ({ field, value }: DslEdit): RefusedEdit['reason'] | undefined => {
      if (field === 'id') {
        const blocks = inBlock('properties')
        for (const { block: entries } of blocks) {
          for (const entry of entries?.nodes ?? []) {
            if (entry.kind === 'statement' && entry.args[0]?.raw === ID_PROPERTY && entry.args[1]) return replace(entry.args[1], value)
          }
        }
        const text = dslQuote(value)
        if (text === undefined) return 'unwritable value'
        const entries = blocks.at(-1)?.block
        if (!entries?.close) properties.push(`${ID_PROPERTY} ${text}`)
        else {
          const at = spans.get(entries.close)!.start
          const last = entries.nodes.findLast((node) => node.kind === 'statement')
          const indent = last ? indentOf(last, source, spans) : indentOf(blocks.at(-1)!, source, spans) + unit
          splices.push({ start: at, end: at, text: `${indent}${ID_PROPERTY} ${text}${eol}` })
        }
        return undefined
      }
      if (field === 'url') {
        const last = inBlock('url').at(-1)
        if (last?.args[1]) return value === '' ? remove(last) : replace(last.args[1], value)
        if (value === '') return undefined
        const text = dslQuote(value)
        if (text === undefined) return 'unwritable value'
        added.push(`url ${text}`)
        return undefined
      }
      const position = positions[field]
      if (position === undefined) return 'no such field'
      if (field === 'tags') return writeTags(value, position)
      // In the block, the last one wins, over the one in position too.
      const token = (field === 'name' ? undefined : inBlock(field).at(-1)?.args[1]) ?? args[position]
      if (token) return replace(token, value)
      return value === '' ? undefined : add(field, field, value)
    }

    const remove = (node: DslStatement): undefined => {
      const { start, end } = spans.get(node)!
      splices.push({ start, end, text: '' })
      return undefined
    }

    /** Tags add up, from every place that gives some: each keeps its own. */
    const writeTags = (value: string, position: number): RefusedEdit['reason'] | undefined => {
      const wanted = new Set(splitTags(value))
      const places: Array<{ tokens: DslToken[]; statement?: DslStatement }> = []
      if (args[position]) places.push({ tokens: [args[position]] })
      for (const node of [...inBlock('tags'), ...inBlock('tag')].sort((a, b) => a.line - b.line)) {
        if (node.args.length > 1) places.push({ tokens: node.args.slice(1), statement: node })
      }
      if (places.some(({ tokens }) => tokens.some(({ raw }) => raw.includes('${')))) return 'constant'
      const kept = places.map(({ tokens }) => tokens.flatMap(({ raw }) => splitTags(raw)).filter((tag) => wanted.has(tag)))
      const present = new Set(kept.flat())
      const missing = [...wanted].filter((tag) => !present.has(tag))
      // One tag to a `tag` statement: a second one goes elsewhere.
      const into = places.findLastIndex((place) => place.statement?.keyword !== 'tag')
      if (into < 0 && missing.length > 0) {
        const reason = add('tags', 'tags', missing.join(','))
        if (reason) return reason
      }
      for (const [index, { tokens, statement: node }] of places.entries()) {
        const before = tokens.flatMap(({ raw }) => splitTags(raw))
        const tags = index === into ? [...kept[index], ...missing] : kept[index]
        if (tags.join(',') === before.join(',')) continue
        if (tags.length === 0 && node) remove(node)
        else {
          const text = dslQuote(tags.join(','))
          if (text === undefined) return 'unwritable value'
          const last = tokens[tokens.length - 1]
          splices.push({ start: tokens[0].offset, end: last.offset + last.text.length, text })
        }
      }
      return undefined
    }

    // In the order of the positions, so that two absent values both find theirs.
    const order: EditableField[] = ['name', 'description', 'technology', 'tags', 'url', 'id']
    const inNewLines: DslEdit[] = []
    const last = args[args.length - 1]
    for (const edit of [...wanted].sort((a, b) => order.indexOf(a.field) - order.indexOf(b.field))) {
      const lines = added.length + properties.length
      const reason = write(edit)
      if (reason) refused.push({ edit, reason })
      else if (added.length + properties.length > lines) inNewLines.push(edit)
    }

    const after = last.offset + last.text.length
    let tail = appended.map((text) => ` ${text}`).join('')
    const own = indentOf(statement, source, spans)
    const child = block?.nodes.find((node) => node.kind === 'statement')
    const indent = child ? indentOf(child, source, spans) : own + unit
    const lines = added.map((text) => `${indent}${text}${eol}`).join('')
    const propertyLines = properties.length === 0 ? ''
      : `${indent}properties {${eol}${properties.map((text) => `${indent}${unit}${text}${eol}`).join('')}${indent}}${eol}`
    if (lines || propertyLines) {
      if (block?.close) {
        const opened = spans.get(statement)!.opened
        const closed = spans.get(block.close)!.start
        if (lines) splices.push({ start: opened, end: opened, text: lines })
        if (propertyLines) splices.push({ start: closed, end: closed, text: propertyLines })
      } else if (last.style === 'textBlock' && !tail) {
        for (const edit of inNewLines) refused.push({ edit, reason: 'text block' })
        continue
      } else tail += ` {${eol}${lines}${propertyLines}${own}}`
    }
    if (tail) splices.push({ start: after, end: after, text: tail })
  }

  let text = ''
  let at = 0
  // At one place, what is added comes before what is removed.
  for (const splice of splices.map((entry, order) => ({ ...entry, order })).sort((a, b) => a.start - b.start || a.end - b.end || a.order - b.order)) {
    text += source.slice(at, splice.start) + splice.text
    at = splice.end
  }
  return { text: text + source.slice(at), refused }
}

/** `value` in the style of the token it replaces, when that style can hold it. */
function spell(value: string, token: DslToken, source: string, eol: string): string | undefined {
  if (token.style === 'bare' && /^[\p{L}\p{N}_.:/?&=%+~@-]+$/u.test(value) && value !== '->' && value !== '=') return value
  const lines = value.replace(/\r\n?/g, '\n').split('\n')
  if (token.style === 'textBlock' && lines.length > 1 && dslQuote(value) !== undefined
    && lines[0] !== '' && !/^\s/.test(lines[0]) && !value.includes('"""') && !value.includes('\\')) {
    const body = /[\r\n]+([ \t]*)/.exec(token.text)?.[1] ?? ''
    const close = /([ \t]*)"""$/.exec(source.slice(token.offset, token.offset + token.text.length))?.[1] ?? body
    return ['"""', ...lines.map((line) => (line === '' ? '' : body + line)), `${close}"""`].join(eol)
  }
  return dslQuote(value)
}

interface Span {
  start: number
  /** End of what opens the block, line end included. */
  opened: number
  end: number
}

function spansOf(nodes: DslNode[]): Map<DslNode, Span> {
  const spans = new Map<DslNode, Span>()
  let at = 0
  const visit = (list: DslNode[]) => {
    for (const node of list) {
      const start = at
      for (const { text } of node.pieces) at += text.length
      const opened = at
      if (node.kind === 'statement' && node.block) {
        visit(node.block.nodes)
        if (node.block.close) visit([node.block.close])
      }
      spans.set(node, { start, opened, end: at })
    }
  }
  visit(nodes)
  return spans
}

function statementAt(nodes: DslNode[], line: number): DslStatement | undefined {
  for (const node of nodes) {
    if (node.kind !== 'statement') continue
    if (node.line === line) return node
    const inner = node.block && statementAt(node.block.nodes, line)
    if (inner) return inner
  }
  return undefined
}

function indentOf(node: DslNode, source: string, spans: Map<DslNode, Span>): string {
  return /^\uFEFF?([ \t]*)/.exec(source.slice(spans.get(node)!.start))![1]
}

/** The indentation the file adds for one level, from its first nested statement. */
function indentUnit(nodes: DslNode[], source: string, spans: Map<DslNode, Span>): string {
  for (const node of nodes) {
    if (node.kind !== 'statement' || !node.block) continue
    const own = indentOf(node, source, spans)
    for (const child of node.block.nodes) {
      if (child.kind !== 'statement') continue
      const indent = indentOf(child, source, spans)
      if (indent.length > own.length && indent.startsWith(own)) return indent.slice(own.length)
    }
    const inner = indentUnit(node.block.nodes, source, spans)
    if (inner !== '    ') return inner
  }
  return '    '
}
