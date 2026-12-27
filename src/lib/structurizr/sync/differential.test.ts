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

import { describe, expect, it } from 'vitest'
import { CORPORA, goldensOf, sourceOf } from '../corpus.testkit'
import { parseWorkspaceJson } from '../json/parse'
import { projectSzWorkspace } from './dslModel.testkit'
import { projectDsl, type DslProjection } from './projectDsl.testkit'

/**
 * Files the official parser reads and the tree declines. Pinned both ways: a file
 * that starts being declined is a regression, and one that stops must be compared.
 */
const DECLINED = [
  'archetypes-for-custom-elements', 'archetypes-for-defaults', 'archetypes-for-extension',
  'archetypes-for-implicit-relationships', 'archetypes-from-workspace-extension-child',
  'archetypes-from-workspace-extension-parent', 'archetypes', 'bulk-operations',
  'constants-and-variables-from-workspace-extension-child', 'deployment-environment-empty',
  'extend/2', 'extend/3', 'extend/4', 'extend/extend-workspace-from-dsl-file',
  'extend/extend-workspace-from-json-file', 'find-element-hierarchical', 'find-element',
  'find-elements-in-flat-group', 'find-elements-in-nested-group', 'source-child', 'test',
].map((name) => `upstream/${name}.dsl`).concat([
  // Directives that change the model from inside a deployment node.
  'element-in-deploymentnode', 'elements-in-deployment', 'relationships-in-deployment',
].map((name) => `adversarial/${name}.dsl`), 'locate/elsewhere.dsl', 'locate/twice.dsl')

/**
 * Files the official parser refuses and the tree accepts, because it does not
 * check views, documentation or duplicates. The Java parser therefore stays the
 * gate: nothing may be written to a file it has not accepted.
 */
const REFUSED_BY_JAVA_ONLY = [
  'big-bank-plc.dsl', 'grouped.dsl', 'hierarchical.dsl',
  ...[
    'decisions/workspace', 'docs/workspace', 'image-view', 'image-views/workspace-via-url',
    'multiple-model-tokens', 'multiple-view-tokens', 'multiple-workspace-tokens',
    'relationship-already-exists',
  ].map((name) => `upstream/${name}.dsl`),
]

describe.each(CORPORA)('tree against the official parser: $name', (corpus) => {
  const source = sourceOf(corpus)
  const goldens = goldensOf(corpus)
  const read = goldens.filter((golden) => golden.refused === undefined)

  /** A file that is not UTF-8 is declined, not guessed. */
  const project = (file: string): DslProjection | undefined => {
    try {
      return projectDsl(file, source)
    } catch (error) {
      if (error instanceof TypeError) return undefined
      throw error
    }
  }
  const accepts = (file: string) => project(file)?.unsupported.length === 0

  it.each(read)('$file', ({ file, json }) => {
    const projection = project(file)
    if (!projection || projection.unsupported.length > 0) {
      // A private corpus has no pinned list: the reason is the result.
      if (corpus.name === 'fixtures') expect(DECLINED).toContain(file)
      else expect.fail(`declined: ${projection?.unsupported.join('; ') ?? 'not UTF-8'}`)
      return
    }
    expect(projection.model).toEqual(projectSzWorkspace(parseWorkspaceJson(json)))
  })

  if (corpus.name !== 'fixtures') return

  it('declines exactly the files it is known to decline', () => {
    expect(read.filter(({ file }) => !accepts(file)).map(({ file }) => file).sort()).toEqual([...DECLINED].sort())
  })

  it('accepts exactly the refused files it is known to accept', () => {
    const accepted = goldens.filter(({ file, refused }) => refused !== undefined && accepts(file))
    expect(accepted.map(({ file }) => file).sort()).toEqual([...REFUSED_BY_JAVA_ONLY].sort())
  })

  it('reads the same model whatever the line ends', () => {
    const lf = source.read('escaping-raw.dsl')!.replaceAll('\r\n', '\n')
    const model = (text: string) => projectDsl('w.dsl', { read: () => text, list: () => undefined })
    expect(model(lf).unsupported).toEqual([])
    expect(model(lf.replaceAll('\n', '\r\n')).model).toEqual(model(lf).model)
  })

  it('compares a real amount of model', () => {
    const models = read.filter(({ file }) => accepts(file) && !file.startsWith('escaping-'))
      .map(({ json }) => projectSzWorkspace(parseWorkspaceJson(json)))
    const count = (part: 'elements' | 'relationships') =>
      models.reduce((sum, model) => sum + Object.keys(model[part]).length, 0)
    expect(count('elements')).toBeGreaterThan(250)
    expect(count('relationships')).toBeGreaterThan(200)
  })
})
