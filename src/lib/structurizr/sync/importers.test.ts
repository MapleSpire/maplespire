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
import { measureFidelity } from '../../import/fidelity'
import { structurizrJsonSource } from '../../import/structurizrJsonSource'
import { parseWorkspaceJson } from '../json/parse'
import { parseWorkspaceWithRefs } from '../parser'
import { CORPORA, goldensOf, sourceOf } from '../corpus.testkit'
import { authorTags, elementKey, modelProperties, projectSzWorkspace, type DslModel } from './dslModel.testkit'

/**
 * What the existing importers lose on the corpus today. Both lists are pinned so
 * that a new loss fails, and so does a fixed one until it is taken off the list.
 */

/** Official JSON into MapleSpire: `<what>` by file. View membership is counted. */
const JSON_IMPORT_LOSSES: Record<string, string[]> = {
  'ambiguous-identifiers.dsl': ['views with a different membership: 2'],
  'locate/forms.dsl': ['views with a different membership: 3'],
  'pret.dsl': ['views with a different membership: 11'],
  'upstream/big-bank-plc.dsl': ['relationship: endpoint-is-group', 'views with a different membership: 5'],
  'upstream/big-bank-plc/internet-banking-system.dsl': ['relationship: endpoint-is-group', 'views with a different membership: 4'],
  'upstream/big-bank-plc/system-landscape.dsl': ['views with a different membership: 1'],
  'upstream/filteredviews.dsl': ['views with a different membership: 2'],
  'upstream/groups-nested.dsl': ['views with a different membership: 1'],
  'upstream/groups.dsl': ['views with a different membership: 2'],
  'upstream/hierarchical-identifiers-and-deployment-nodes-1.dsl': [
    'relationship: endpoint-is-group', 'relationship: endpoint-is-group', 'views with a different membership: 1',
  ],
  'upstream/no-relationship.dsl': ['views with a different membership: 1'],
  'upstream/test.dsl': ['view: image', 'views with a different membership: 6'],
  'upstream/this.dsl': ['relationship: endpoint-is-group', 'views with a different membership: 3'],
}

/** The in-browser DSL parser, whose elements differ from the official ones. */
const DSL_IMPORT_DIVERGES = [
  'escaping-generated', 'escaping-raw', 'trailing-space',
  'locate/elsewhere', 'locate/forms', 'locate/one', 'locate/twice', 'locate/two',
  ...[
    'const-backslash-quote', 'const-builds-newline', 'const-chain', 'const-in-deployment', 'element-in-deploymentnode',
    'elements-in-deployment', 'include-dotdot/deep/workspace', 'include-in-views/workspace', 'var-in-views-before-model',
  ].map((name) => `adversarial/${name}`),
  ...[
    'archetypes-for-defaults', 'archetypes-for-extension', 'archetypes-from-workspace-extension-child', 'archetypes',
    'big-bank-plc/internet-banking-system', 'big-bank-plc/system-landscape', 'bulk-operations',
    'constants-and-variables-from-workspace-extension-child', 'deployment-view-animation', 'extend/2', 'extend/3',
    'extend/4', 'extend/extend-workspace-from-dsl-file', 'extend/extend-workspace-from-json-file', 'filteredviews',
    'find-element-hierarchical', 'find-element', 'image-views/workspace-via-source', 'include-directory',
    'include-file', 'multi-line', 'source-child', 'test', 'text-block', 'workspace-with-bom',
  ].map((name) => `upstream/${name}`),
].map((name) => `${name}.dsl`)

const corpus = CORPORA[0]
const goldens = goldensOf(corpus).filter((golden) => golden.refused === undefined)

describe('losses of the existing importers', () => {
  it('official JSON: no element, name or relationship description is lost', async () => {
    const losses: Record<string, string[]> = {}
    let measured = 0
    for (const { file, json } of goldens) {
      const workspace = parseWorkspaceJson(json)
      if (workspace.elements.length === 0) continue
      const report = measureFidelity(workspace, await structurizrJsonSource.run!(json))
      measured++
      expect(report.elements.missing, file).toEqual([])
      for (const labels of [report.labels.elementNames, report.labels.relationshipDescriptions]) {
        expect([...labels.changed, ...labels.vanished], file).toEqual([])
      }
      const found = [
        ...report.relationships.authored.missing.map(({ reason }) => `relationship: ${reason}`),
        ...report.views.missing.map(({ kind }) => `view: ${kind}`),
        ...(report.viewMembership.viewsWithLoss
          ? [`views with a different membership: ${report.viewMembership.viewsWithLoss}`]
          : []),
      ]
      if (found.length > 0) losses[file] = found
    }
    expect(measured).toBeGreaterThan(65)
    expect(losses).toEqual(JSON_IMPORT_LOSSES)
  }, 60_000)

  it('in-browser DSL parser: diverges on exactly the known files', () => {
    const source = sourceOf(corpus)
    const diverging = goldens.filter(({ file, json }) => {
      const expected = projectSzWorkspace(parseWorkspaceJson(json)).elements
      return JSON.stringify(browserElements(source.read(file)!)) !== JSON.stringify(sorted(expected))
    })
    expect(diverging.map(({ file }) => file).sort()).toEqual([...DSL_IMPORT_DIVERGES].sort())
  })
})

function sorted(elements: DslModel['elements']) {
  return Object.keys(elements).sort().map((key) => {
    const { type, name, description, technology, url, tags, properties } = elements[key]
    return [key, type, name, description, technology, url, tags, properties]
  })
}

function browserElements(text: string) {
  let parsed: ReturnType<typeof parseWorkspaceWithRefs>
  try {
    parsed = parseWorkspaceWithRefs(text)
  } catch {
    return 'refused'
  }
  const byPath = new Map(parsed.allElements.map((element) => [element.path, element]))
  const keyOf = (element: (typeof parsed.allElements)[number]): string =>
    elementKey(element.kind, element.name, element.parentPath ? keyOf(byPath.get(element.parentPath)!) : undefined)
  return sorted(Object.fromEntries(parsed.allElements.map((element) => [keyOf(element), {
    type: element.kind,
    name: element.name,
    description: element.description,
    technology: element.technology,
    url: element.url,
    tags: authorTags(element.kind, element.tags),
    properties: modelProperties(element.properties),
  }])))
}
