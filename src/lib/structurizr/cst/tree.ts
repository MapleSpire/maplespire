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

import { lexDsl, type DslLogicalLine, type DslPiece, type DslProblem, type DslToken } from './lexer'

/**
 * Lossless syntax tree of one DSL file: `printDsl(parseDsl(s)) === s` for any s.
 *
 * The tree knows statements and blocks, nothing about their meaning. A file that
 * the official parser would refuse still gives a tree; `problems` says why it
 * must not be edited.
 */
export interface DslTree {
  nodes: DslNode[]
  problems: DslProblem[]
}

export type DslNode = DslOpaque | DslStatement

/** Blank lines, comments, and the body of an inline script. */
export interface DslOpaque {
  kind: 'opaque'
  pieces: DslPiece[]
  line: number
}

export interface DslStatement {
  kind: 'statement'
  pieces: DslPiece[]
  /** Without `identifier =` nor the `{` that opens the block. */
  args: DslToken[]
  /** `x` in `x = container "X"`. */
  identifier?: DslToken
  /** First word, without case (`foldCase`). */
  keyword: string
  line: number
  block?: { nodes: DslNode[]; close?: DslOpaque }
}

/** Statements whose last value may be the text `{` without opening a block. */
const VALUE_KEYWORDS = new Set(['tags', 'tag', 'description', 'technology', 'url'])

export function parseDsl(source: string): DslTree {
  const { lines, problems } = lexDsl(source)
  const root: DslNode[] = []
  const open: Array<{ statement: DslStatement; script: boolean }> = []
  // Block comments nest: the parser opens a context for each line starting one.
  let commentDepth = 0

  for (const line of lines) {
    const siblings = open.at(-1)?.statement.block?.nodes ?? root
    const opaque = (): DslOpaque => ({ kind: 'opaque', pieces: line.pieces, line: line.line })
    if (line.tokens.length === 0) {
      siblings.push(opaque())
      continue
    }
    const trimmed = line.joined.trim()

    if (open.at(-1)?.script) {
      if (trimmed === '}') open.pop()!.statement.block!.close = opaque()
      else siblings.push(opaque())
      continue
    }

    const statement = toStatement(line)
    const firstWord = statement.args[0]?.raw ?? ''
    if (trimmed.startsWith('/*') && trimmed.endsWith('*/')) {
      siblings.push(opaque())
    } else if (firstWord.startsWith('/*')) {
      commentDepth++
      siblings.push(opaque())
    } else if (commentDepth > 0) {
      if (trimmed.endsWith('*/')) commentDepth--
      siblings.push(opaque())
    } else if (firstWord === '}') {
      const closing = open.pop()
      if (closing) closing.statement.block!.close = opaque()
      else {
        problems.push({ line: line.line, message: 'Unexpected end of block.' })
        siblings.push(opaque())
      }
    } else {
      siblings.push(statement)
      if (statement.block) open.push({ statement, script: statement.keyword === '!script' })
    }
  }

  for (const { statement } of open) problems.push({ line: statement.line, message: 'Block never closed.' })
  if (commentDepth > 0) problems.push({ line: lines.length, message: 'Unterminated block comment.' })
  return { nodes: root, problems }
}

/** A word as the official parser compares it: Java's `equalsIgnoreCase` takes `ſ` for an `s`, `ı` and `İ` for an `i`. */
export const foldCase = (word: string) => word.replace(/ſ/g, 's').replace(/[ıİ]/g, 'i').toLowerCase()

function toStatement(line: DslLogicalLine): DslStatement {
  let args = line.tokens
  let identifier: DslToken | undefined
  if (args.length >= 3 && args[1].raw === '=') {
    identifier = args[0]
    args = args.slice(2)
  }
  const keyword = foldCase(args[0].raw)
  const last = args[args.length - 1]
  // The parser does not look at the quotes: `container "{"` opens a block.
  // `{` alone on its line opens a parallel sequence in a dynamic view.
  const opens = last.raw === '{' && !(VALUE_KEYWORDS.has(keyword) && last.style !== 'bare')
  return {
    kind: 'statement',
    pieces: line.pieces,
    args: opens ? args.slice(0, -1) : args,
    identifier,
    keyword,
    line: line.line,
    ...(opens ? { block: { nodes: [] } } : {}),
  }
}

export function printDsl(tree: DslTree): string {
  const out: string[] = []
  const pieces = (list: DslPiece[]) => {
    for (const piece of list) out.push(piece.text)
  }
  const visit = (nodes: DslNode[]) => {
    for (const node of nodes) {
      pieces(node.pieces)
      if (node.kind === 'statement' && node.block) {
        visit(node.block.nodes)
        if (node.block.close) pieces(node.block.close.pieces)
      }
    }
  }
  visit(tree.nodes)
  return out.join('')
}
