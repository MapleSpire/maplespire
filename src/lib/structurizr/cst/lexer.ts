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
 * Lossless lexer for the Structurizr DSL.
 *
 * It follows the official parser (structurizr/java 5.0.3, `preProcessLines` and
 * `Tokenizer`), which works line by line, and NOT the import tokenizer next door
 * (`../tokenizer.ts`), which reads a friendlier language than the real one:
 *
 * - a comment is a whole line starting with `//` or `#`; after a statement those
 *   characters are ordinary text;
 * - a quote opens a string only at the start of a token, and only `"` does;
 * - a trailing `\` joins the next line, a trailing `"""` opens a text block;
 * - the escapes are `\"` and `\n`. A backslash does not escape a backslash.
 *
 * Every character of the source belongs to exactly one piece, so concatenating
 * the pieces gives the file back.
 */

/** Text that carries no meaning: spaces, comments, line ends, the BOM. */
export interface DslTrivia {
  kind: 'trivia'
  text: string
}

export interface DslToken {
  kind: 'token'
  /** Exactly as written, quotes included. */
  text: string
  /** Without quotes, escapes untouched: what `${…}` substitution works on. */
  raw: string
  style: 'bare' | 'quoted' | 'textBlock'
  /** UTF-16 offset in the file, a BOM included. */
  offset: number
  /** 1-based. */
  line: number
  column: number
}

export type DslPiece = DslTrivia | DslToken

/** One statement as the parser sees it: continuations and text blocks joined. */
export interface DslLogicalLine {
  pieces: DslPiece[]
  tokens: DslToken[]
  /** The joined source, which is what the parser tests for block comments. */
  joined: string
  line: number
}

export interface DslProblem {
  line: number
  message: string
}

const TEXT_BLOCK = '"""'
const COMMENT_LINE = /^[ \t\v\f]*(?:\/\/|#)/
/** `Character.isWhitespace`: no no-break space, which is part of a word. */
// eslint-disable-next-line no-control-regex
const JAVA_WHITESPACE = /[\t-\r\u001c-\u0020\u1680\u2000-\u2006\u2008-\u200a\u2028\u2029\u205f\u3000]/

const isWhitespace = (ch: string) => JAVA_WHITESPACE.test(ch)

/** Decodes a DSL file, or throws: the parser reads UTF-8 and refuses the rest. */
export function decodeDsl(bytes: Uint8Array): string {
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
}

export function unescapeDsl(raw: string): string {
  // Two passes in this order, as `Tokens.get` does.
  return raw.replaceAll('\\"', '"').replaceAll('\\n', '\n')
}

interface PhysicalLine {
  start: number
  /** End of the content, before the line end. */
  end: number
  text: string
}

function physicalLines(source: string): PhysicalLine[] {
  const lines: PhysicalLine[] = []
  const lineEnd = /\r\n|\n|\r/g
  let start = 0
  for (let m = lineEnd.exec(source); m; m = lineEnd.exec(source)) {
    lines.push({ start, end: m.index, text: source.slice(start, m.index) })
    start = lineEnd.lastIndex
  }
  if (start < source.length) lines.push({ start, end: source.length, text: source.slice(start) })
  return lines
}

export function lexDsl(source: string): { lines: DslLogicalLine[]; problems: DslProblem[] } {
  const physical = physicalLines(source)
  const problems: DslProblem[] = []
  const lines: DslLogicalLine[] = []

  for (let i = 0; i < physical.length; ) {
    const first = i
    // `offsets[k]` is where character k of `joined` sits in the file.
    let joined = ''
    const offsets: number[] = []
    const take = (from: number, to: number) => {
      joined += source.slice(from, to)
      for (let at = from; at < to; at++) offsets.push(at)
    }

    let textBlock: { start: number; end: number; value: string } | undefined
    for (let continued = false; i < physical.length; ) {
      const { start, end, text } = physical[i++]
      // The parser strips a BOM after this step, so on line 1 it hides a comment.
      const comment = COMMENT_LINE.test(text)
      if (!comment && text.endsWith('\\')) {
        take(start, end - 1)
        continued = true
        continue
      }
      if (!comment && text.endsWith(TEXT_BLOCK)) {
        take(start, end - TEXT_BLOCK.length)
        const body: string[] = []
        while (i < physical.length && !physical[i].text.endsWith(TEXT_BLOCK)) body.push(physical[i++].text)
        if (i >= physical.length) {
          problems.push({ line: first + 1, message: 'Unterminated text block.' })
          textBlock = { start: end - TEXT_BLOCK.length, end: source.length, value: '' }
        } else {
          textBlock = { start: end - TEXT_BLOCK.length, end: physical[i].end, value: '' }
          i++
          if (body.length === 0) problems.push({ line: first + 1, message: 'Empty text block.' })
          else if (body.some((l) => l.includes(TEXT_BLOCK))) {
            problems.push({ line: first + 1, message: 'Text block marker inside a text block.' })
          } else {
            const indent = [...body[0]].findIndex((ch) => !isWhitespace(ch))
            const strip = indent < 0 ? body[0].length : indent
            if (body.some((l) => l.length > 0 && l.length < strip)) {
              problems.push({ line: first + 1, message: 'Text block line shorter than the indentation of its first line.' })
            }
            textBlock.value = body.map((l) => l.slice(strip)).join('\n')
          }
        }
        break
      }
      if (continued) {
        let at = 0
        while (at < text.length && isWhitespace(text[at])) at++
        take(start + at, end)
      } else take(start, end)
      break
    }

    const start = physical[first].start
    const end = i < physical.length ? physical[i].start : source.length
    lines.push(buildLine(source, { start, end, joined, offsets, textBlock }, first + 1, physical, problems))
  }
  return { lines, problems }
}

function buildLine(
  source: string,
  span: {
    start: number
    end: number
    joined: string
    offsets: number[]
    textBlock?: { start: number; end: number; value: string }
  },
  line: number,
  physical: PhysicalLine[],
  problems: DslProblem[],
): DslLogicalLine {
  const { joined, offsets, textBlock } = span
  const tokens: DslToken[] = []
  const add = (start: number, end: number, raw: string, style: DslToken['style']) => {
    let row = line - 1
    while (row + 1 < physical.length && physical[row + 1].start <= start) row++
    tokens.push({
      kind: 'token', text: source.slice(start, end), raw, style,
      offset: start, line: row + 1, column: start - physical[row].start + 1,
    })
  }

  const from = joined.startsWith('\ufeff') ? 1 : 0
  if (!COMMENT_LINE.test(joined.slice(from))) {
    for (let i = from; i < joined.length; ) {
      if (isWhitespace(joined[i])) {
        i++
        continue
      }
      const begin = i
      const quoted = joined[i] === '"'
      i++
      let closed = false
      for (; i < joined.length; i++) {
        const ch = joined[i]
        if (ch === '"' && joined[i - 1] === '\\') continue
        if (quoted ? ch === '"' : isWhitespace(ch)) {
          closed = true
          break
        }
      }
      if (quoted && !closed) problems.push({ line, message: 'Unterminated string.' })
      const raw = joined.slice(quoted ? begin + 1 : begin, i)
      if (quoted && closed) i++
      add(offsets[begin], offsets[i - 1] + 1, raw, quoted ? 'quoted' : 'bare')
    }
    if (textBlock) {
      if (joined.length > 0 && !isWhitespace(joined[joined.length - 1])) {
        problems.push({ line, message: 'Text block glued to the previous word.' })
      }
      add(textBlock.start, textBlock.end, textBlock.value, 'textBlock')
    }
  }

  const pieces: DslPiece[] = []
  let at = span.start
  for (const token of tokens) {
    if (token.offset > at) pieces.push({ kind: 'trivia', text: source.slice(at, token.offset) })
    pieces.push(token)
    at = token.offset + token.text.length
  }
  if (span.end > at) pieces.push({ kind: 'trivia', text: source.slice(at, span.end) })
  return { pieces, tokens, joined: joined.slice(from), line }
}
