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
 * A document changed directly is not in the ledger, so the tool would be
 * answered before that change is stored. Under `ai/`, in the overlay writer and in the merge,
 * a document is changed through `durableWrites.ts` only.
 */
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'

const SRC = join(import.meta.dirname, '..')
const MUTATORS = new Set(['change', 'changeAt', 'update', 'merge'])

/** Calls of a document mutator, by syntax: comments and strings do not count. */
function rawChanges(file: string, source: string): string[] {
  const found: string[] = []
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true)
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const callee = node.expression
      const name = ts.isPropertyAccessExpression(callee) ? callee.name.text
        : ts.isElementAccessExpression(callee) && ts.isStringLiteralLike(callee.argumentExpression) ? callee.argumentExpression.text
          : undefined
      // `createHash(..).update(text)` is not a document: a mutator takes a function
      // (or, for `merge`, another handle).
      const takesFunction = node.arguments.some((a) => ts.isArrowFunction(a) || ts.isFunctionExpression(a))
      if (name && MUTATORS.has(name) && (takesFunction || name === 'change' || name === 'changeAt')) {
        found.push(`${file}:${tree.getLineAndCharacterOfPosition(node.getStart()).line + 1}`)
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(tree)
  return found
}

describe('no document is changed outside the ledger', () => {
  it('under ai/', () => {
    const files = readdirSync(join(SRC, 'ai'), { recursive: true, encoding: 'utf8' })
      .filter((file) => file.endsWith('.ts') && !file.endsWith('.test.ts'))
    expect(files.length).toBeGreaterThan(20)
    expect(files).toContain(join('core', 'modelOps.ts'))
    expect(files.flatMap((file) => rawChanges(join('ai', file), readFileSync(join(SRC, 'ai', file), 'utf8')))).toEqual([])
  })

  it('in overlaySegments.ts, but for the segment being born, flushed before anything names it', () => {
    const source = readFileSync(join(SRC, 'overlaySegments.ts'), 'utf8')
    expect(rawChanges('overlaySegments.ts', source)).toHaveLength(1)
    const birth = source.slice(source.indexOf('export async function createClaimedOverlaySegment'), source.indexOf('export function publishOverlaySegment'))
    expect(rawChanges('birth', `${birth}`)).toHaveLength(1)
  })

  it('in the merge of a draft', () => {
    const source = readFileSync(join(SRC, 'draft', 'applyMerge.ts'), 'utf8')
    expect(source).toContain('changeNoted(')
    expect(rawChanges('applyMerge.ts', source)).toEqual([])
  })

  it('the detector sees each form', () => {
    expect(rawChanges('x', 'h.change((d) => {})')).toHaveLength(1)
    expect(rawChanges('x', 'h?.change(fn)')).toHaveLength(1)
    expect(rawChanges('x', "h['change'](fn)")).toHaveLength(1)
    expect(rawChanges('x', 'h.update((d) => d)')).toHaveLength(1)
    expect(rawChanges('x', "// h.change(fn)\nhash.update('text'); changeNoted(h, fn)")).toEqual([])
  })
})
