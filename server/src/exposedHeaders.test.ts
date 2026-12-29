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
 * A browser hides from a page every response header of another origin that the
 * server does not name in `Access-Control-Expose-Headers`. The client then
 * reads none: without `X-Read-Model-Workspace-Generation` it took the render it
 * had just received for an old one, and asked for it again without a pause.
 * `index.ts` boots on import, so its list is read in its source.
 */
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'

const CLIENT = path.resolve(import.meta.dirname, '../../src')

/** The names in `exposedHeaders` of the `cors()` call, in lower case. */
function exposed(): string[] {
  const source = ts.createSourceFile('index.ts', readFileSync(path.join(import.meta.dirname, 'index.ts'), 'utf8'), ts.ScriptTarget.Latest, true)
  const found: string[][] = []
  const visit = (node: ts.Node): void => {
    if (ts.isPropertyAssignment(node) && node.name.getText() === 'exposedHeaders' && ts.isArrayLiteralExpression(node.initializer)) {
      found.push(node.initializer.elements.map((element) => {
        if (!ts.isStringLiteral(element)) throw new Error(`not a plain name: ${element.getText()}`)
        return element.text.toLowerCase()
      }))
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  expect(found, 'void-run guard: one list').toHaveLength(1)
  return found[0]!
}

/** Every `x-read-model-…` header the client's code names. */
function readByTheClient(): string[] {
  const names = new Set<string>()
  for (const file of readdirSync(CLIENT, { recursive: true, encoding: 'utf8' })) {
    if (!/\.tsx?$/.test(file) || /\.test\.tsx?$/.test(file)) continue
    for (const [name] of readFileSync(path.join(CLIENT, file), 'utf8').matchAll(/x-read-model-[a-z-]*[a-z]/gi)) names.add(name.toLowerCase())
  }
  return [...names].sort()
}

describe('the headers of the read model, for an application on another origin', () => {
  it('every one the client reads is exposed', () => {
    const read = readByTheClient()
    expect(read, 'void-run guard: the client reads the two generations').toEqual(
      expect.arrayContaining(['x-read-model-render-generation', 'x-read-model-workspace-generation']))
    const list = exposed()
    expect(read.filter((name) => !list.includes(name))).toEqual([])
  })
})
