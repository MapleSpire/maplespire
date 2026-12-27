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
import { CORPORA, goldensOf, markedGoldenOf, sourceOf } from '../corpus.testkit'
import { unescapeDsl } from '../cst/lexer'
import type { DslSource } from '../cst/source'
import { parseDsl, printDsl } from '../cst/tree'
import { parseWorkspaceJson } from '../json/parse'
import { locateItems, markWorkspace, type LocatedWorkspace, type MarkedWorkspace } from './locate'

/** Workspaces the official parser reads and that cannot be edited at all, with the reason. */
const REFUSED: Record<string, string> = {
  ...Object.fromEntries([
    'archetypes-from-workspace-extension-child', 'constants-and-variables-from-workspace-extension-child',
    'extend/2', 'extend/3', 'extend/4', 'extend/extend-workspace-from-dsl-file',
    'extend/extend-workspace-from-json-file', 'find-element', 'source-child',
  ].map((name) => [`upstream/${name}.dsl`, 'workspace extends'])),
  // `!include ${NAME}`
  'upstream/big-bank-plc/internet-banking-system.dsl': '!include of a constant',
  'upstream/big-bank-plc/system-landscape.dsl': '!include of a constant',
  // `!element` on a deployment environment, which takes no properties.
  'upstream/deployment-environment-empty.dsl': 'refuses the marked copy',
}

/** Items outside deployment that have no single statement of their own. */
const UNLINKED: Record<string, Partial<Record<string, number>>> = {
  'adversarial/element-in-deploymentnode.dsl': { amended: 1 },
  'adversarial/elements-in-deployment.dsl': { amended: 1 },
  'adversarial/relationships-in-deployment.dsl': { amended: 1 },
  // A text block that ends with a backslash has no spelling as a string.
  'locate/forms.dsl': { undeclared: 1 },
  'locate/twice.dsl': { amended: 1, shared: 2 },
  'locate/elsewhere.dsl': { amended: 6, archetype: 4, undeclared: 1 },
  // Created through an archetype: the keyword is the author's own.
  'upstream/archetypes-for-custom-elements.dsl': { undeclared: 1 },
  'upstream/archetypes-for-defaults.dsl': { archetype: 3 },
  'upstream/archetypes-for-extension.dsl': { archetype: 1, undeclared: 2 },
  'upstream/archetypes-for-implicit-relationships.dsl': { undeclared: 1 },
  'upstream/archetypes.dsl': { undeclared: 5 },
  'upstream/bulk-operations.dsl': { amended: 6, shared: 24 },
  'upstream/find-element-hierarchical.dsl': { amended: 1 },
  'upstream/find-elements-in-flat-group.dsl': { amended: 3, shared: 3 },
  'upstream/find-elements-in-nested-group.dsl': { amended: 3, shared: 3 },
  // Included once by name and once with its directory.
  'upstream/include-directory.dsl': { shared: 3 },
  'upstream/test.dsl': { amended: 3 },
}

const KEYWORDS: Record<string, string> = {
  person: 'person', softwareSystem: 'softwaresystem', container: 'container', component: 'component', customElement: 'element',
}

function locate(corpus: (typeof CORPORA)[number], file: string, json: string) {
  const marked = markWorkspace(file, sourceOf(corpus))
  return { marked, result: marked.editable ? locateItems(marked, json, markedGoldenOf(corpus, file)) : marked }
}

describe.each(CORPORA)('each item at its own statement: $name', (corpus) => {
  const read = goldensOf(corpus).filter(({ refused }) => refused === undefined)

  it.each(read)('$file', ({ file, json }) => {
    const { marked, result } = locate(corpus, file, json)
    const known = corpus.name === 'fixtures' ? REFUSED[file] : undefined
    if (known !== undefined || !result.editable) {
      expect(result.editable ? 'editable' : result.reasons.join('; ')).toContain(known ?? 'editable')
      return
    }

    // The mark says which statement; its text says, independently, that it is the right one.
    const workspace = parseWorkspaceJson(json)
    const textAt = (id: string, index: number) => {
      const raw = result.located.get(id)!.statement.args[index]?.raw
      return raw === undefined || raw.includes('${') ? undefined : unescapeDsl(raw)
    }
    for (const { id, kind, name, rawName } of workspace.elements) {
      if (!result.located.has(id)) continue
      expect(result.located.get(id)!.statement.keyword).toBe(KEYWORDS[kind])
      expect(textAt(id, 1) ?? rawName ?? name).toBe(rawName ?? name)
    }
    const written = workspace.relationships.filter(({ linkedRelationshipId }) => !linkedRelationshipId)
    for (const { id, description = '' } of written) {
      if (!result.located.has(id)) continue
      const { args } = result.located.get(id)!.statement
      expect(textAt(id, args[0].raw === '->' ? 2 : 3) ?? description).toBe(description)
    }

    // Nothing is left unsaid, and no statement is claimed by two items.
    const all = [...workspace.elements, ...written].map(({ id }) => id).sort()
    expect([...result.located.keys(), ...result.unlinked.keys()].sort()).toEqual(all)
    expect(new Set([...result.located.values()].map(({ statement }) => statement)).size).toBe(result.located.size)

    const counts: Record<string, number> = {}
    for (const reason of result.unlinked.values()) if (reason !== 'deployment') counts[reason] = (counts[reason] ?? 0) + 1
    expect(counts).toEqual((corpus.name === 'fixtures' && UNLINKED[file]) || {})

    // Marking works on a copy.
    for (const [path, tree] of (marked as MarkedWorkspace).trees) expect(printDsl(tree) === sourceOf(corpus).read(path)).toBe(true)
  })

  if (corpus.name !== 'fixtures') return

  it('has no stale expectation', () => {
    const files = read.map(({ file }) => file)
    expect([...Object.keys(REFUSED), ...Object.keys(UNLINKED)].filter((file) => !files.includes(file))).toEqual([])
  })

  const jsonOf = (file: string) => read.find((golden) => golden.file === file)!.json
  const placesIn = (file: string) => {
    const json = jsonOf(file)
    const { located } = locate(corpus, file, json).result as LocatedWorkspace
    const { elements, relationships } = parseWorkspaceJson(json)
    return Object.fromEntries([...elements.map((e) => [e.id, e.name]), ...relationships.map((r) => [r.id, r.description])]
      .filter(([id]) => located.has(id!))
      .map(([id, label]) => [label, `${located.get(id!)!.file}:${located.get(id!)!.statement.line}`]))
  }

  it('finds the statement of a file that two workspaces include', () => {
    const shared = { Identity: 'locate/shared.dsl:1', Login: 'locate/shared.dsl:2', 'Signs in': 'locate/shared.dsl:4' }
    expect(placesIn('locate/one.dsl')).toEqual({ Customer: 'locate/one.dsl:3', ...shared })
    expect(placesIn('locate/two.dsl')).toMatchObject({ Shop: 'locate/two.dsl:3', Trusts: 'locate/two.dsl:8', ...shared })
  })

  it('does not place an item that another statement also describes', () => {
    expect(placesIn('locate/elsewhere.dsl')).toEqual({
      Complete: 'locate/elsewhere.dsl:15',
      'Named like a keyword': 'locate/elsewhere.dsl:41',
      'Only its child comes from a file': 'locate/elsewhere.dsl:42',
    })
  })

  it('places `this`, groups, and declarations without a block', () => {
    expect(placesIn('locate/forms.dsl')).toMatchObject({
      'No block': 'locate/forms.dsl:10',
      Grouped: 'locate/forms.dsl:17',
      'Has properties': 'locate/forms.dsl:19',
      'Payments web': 'locate/forms.dsl:24',
      'Text block, no block': 'locate/forms.dsl:27',
      Run: 'locate/forms.dsl:42',
      'Explicit, to this': 'locate/forms.dsl:45',
      Implicit: 'locate/forms.dsl:46',
      'Reads from': 'locate/forms.dsl:62',
    })
  })

  describe('refuses the whole workspace', () => {
    const file = 'locate/one.dsl'
    const marked = markWorkspace(file, sourceOf(corpus)) as MarkedWorkspace
    const json = jsonOf(file)
    const copy = markedGoldenOf(corpus, file)
    const reasonsFor = (original: string, read: string) => {
      const result = locateItems(marked, original, read)
      return result.editable ? 'editable' : result.reasons.join()
    }

    it('when the marks change anything else', () => {
      expect(reasonsFor(json, copy)).toBe('editable')
      expect(reasonsFor(json, copy.replace('"Login"', '"Logout"'))).toContain('change what the official parser reads')
    })

    it('when a mark lands outside the elements and relationships', () => {
      const parsed = JSON.parse(copy) as { model: { properties?: Record<string, string> } }
      parsed.model.properties = { 'maplespire.at.0': 'locate/one.dsl:3' }
      expect(reasonsFor(json, JSON.stringify(parsed))).toContain('change what the official parser reads')
    })

    it('when a mark is not one that was written', () => {
      expect(reasonsFor(json, copy.replace('locate/shared.dsl:2', 'locate/shared.dsl:1'))).toContain('unknown mark')
    })

    it('when the author already uses the reserved property', () => {
      const used = json.replace('"name" : "Login"', '"properties" : { "maplespire.at.0" : "x" }, "name" : "Login"')
      expect(used).not.toBe(json)
      expect(reasonsFor(used, copy)).toContain('already uses')
    })

    it('when the official parser refuses the copy', () => {
      expect(reasonsFor(json, '{"error":"Unexpected tokens","line":3}')).toContain('Unexpected tokens')
    })
  })
})

describe('markWorkspace', () => {
  const repository = (files: Record<string, string>): DslSource => ({ read: (path) => files[path], list: () => undefined })
  const reasonsFor = (files: Record<string, string>) => {
    const marked = markWorkspace('w.dsl', repository(files))
    return marked.editable ? 'editable' : marked.reasons.join('; ')
  }
  const model = (body: string) => `workspace {\nmodel {\n${body}\n}\n}\n`

  it('says why a workspace cannot be read with certainty', () => {
    expect(reasonsFor({ 'w.dsl': model('person "A"') })).toBe('editable')
    expect(reasonsFor({ 'w.dsl': model('${KIND} "A"') })).toContain('w.dsl:3: a constant stands for a keyword')
    // One that closes a block nobody reads would move everything after it.
    expect(reasonsFor({ 'w.dsl': model('properties {\n${CLOSE}\n!element s {\n}\nproperties\n}') })).toContain('w.dsl:4: a constant')
    expect(reasonsFor({ 'w.dsl': model('archetypes {\nperspectives = group\n}') })).toContain('w.dsl:4: an archetype takes the name of a keyword')
    expect(reasonsFor({ 'w.dsl': model('archetypes {\n${NAME} = group\n}') })).toContain('an archetype takes the name of a keyword')
    expect(reasonsFor({ 'w.dsl': 'workspace ${E} base.dsl {\n}\n' })).toContain('w.dsl:1: workspace extends')
    for (const name of ['"${ORG} shop"', '""', '"end"']) expect(reasonsFor({ 'w.dsl': `workspace ${name} "Description" {\n}\n` })).toBe('editable')
    expect(reasonsFor({ 'w.dsl': model('archetypes {\nweb = container\nweb {\ntags "Late"\n}\n}') })).toContain('w.dsl:5: a default archetype')
    expect(reasonsFor({ 'w.dsl': model('!const O "{"\n!elements "element==s" ${O}\ndescription "Changed"\n}') })).toContain('w.dsl:3: a constant stands for')
    expect(reasonsFor({ 'w.dsl': model('!const O "${NONE}{"') })).toContain('a constant stands for')
    expect(reasonsFor({ 'w.dsl': model('!var O "{"\n!elements "element==s" ${O}\ndescription "Changed"\n}') })).toContain('w.dsl:3: a constant stands for')
    expect(reasonsFor({ 'w.dsl': model('!include missing.dsl') })).toContain('missing.dsl: not found')
    expect(reasonsFor({ 'w.dsl': model('!include ../w.dsl') })).toContain('outside the repository')
    expect(reasonsFor({ 'w.dsl': model('!include w.dsl') })).toContain('includes itself')
    expect(reasonsFor({ 'w.dsl': model('person "A" {') })).toContain('Block never closed')
    // A file read only for the views can still close a block it did not open.
    expect(reasonsFor({ 'w.dsl': 'workspace {\nviews {\n!include v.dsl\n}\n}\n', 'v.dsl': '}\n' })).toContain('v.dsl:1')
  })

  // Each of these was linked to the statement of S or T, which does not say what they say.
  it('refuses what the official parser reads otherwise than the tree', () => {
    const s = 's = softwareSystem "S" "Original"\n'
    const t = 't = softwareSystem "T" "dt" {\nproperties\nk "v"\n}\ntags "Late"\nproperties {\nopen "{"\n}\n}'
    expect(reasonsFor({ 'w.dsl': model(`!var E "="\n${s}x "\${E}" !elements "element==s" {\ndescription "Changed"\n}`) })).toContain('w.dsl:3: a constant stands for')
    expect(reasonsFor({ 'w.dsl': model(`!const E "\${NONE}="\n${s}`) })).toContain('a constant stands for')
    expect(reasonsFor({ 'w.dsl': model(t) }).split('; ')).toEqual([
      'w.dsl:4: properties without {', 'w.dsl:5: unknown statement k', 'w.dsl:7: tags describes no item', 'w.dsl:9: a property whose value is `{`',
    ])
    expect(reasonsFor({ 'w.dsl': model('s = softwareSystem "S" {\nperspectives\n}') })).toContain('perspectives without {')
    expect(reasonsFor({ 'w.dsl': model('group "G" {\nurl "https://example.com"\n}') })).toContain('url describes no item')
    expect(reasonsFor({ 'w.dsl': model('shop "S"') })).toContain('w.dsl:3: unknown statement shop')
    // A file is read again where its fields would describe nothing.
    const twice = 'archetypes {\nshop = softwareSystem\n}\ns = shop "S" {\n!include body.dsl\n}'
    expect(reasonsFor({ 'w.dsl': model(twice), 'body.dsl': 'tags "A"\n' })).toBe('editable')
    expect(reasonsFor({ 'w.dsl': model(`${twice}\n!include body.dsl`), 'body.dsl': 'tags "A"\n' })).toBe('body.dsl:1: tags describes no item')
  })

  it('accepts what the model may hold besides elements', () => {
    for (const body of [
      '!identifiers hierarchical', '!impliedRelationships false', '!const NAME "Shop"', 'properties {\nproperties "a name like another"\n}',
      'archetypes {\nWeb = container\nhttps = -> {\n}\n}\ns = softwareSystem "S" {\na = web "A" {\ntags "T"\n}\n}\nu = person "U"\nu --https-> s',
      'url = softwareSystem "Url"\nurl -> url "Itself"', '!element node {\ninfrastructureNode "DNS"\n}',
    ]) expect(reasonsFor({ 'w.dsl': model(body) })).toBe('editable')
  })

  it('reads keywords as Java compares them', () => {
    const typeOf = (body: string) => [...(markWorkspace('w.dsl', repository({ 'w.dsl': model(body) })) as MarkedWorkspace).marks.values()].map(({ type }) => type)
    expect(typeOf('!elementſ "element==s" {\ntags "Changed"\n}')).toEqual(['!elements'])
    expect(typeOf('!relatıonſhİp r {\ntags "Changed"\n}')).toEqual(['!relationship'])
    expect(typeOf('PERSON "A"')).toEqual(['person'])
  })

  it('knows an item that a field of another file describes', () => {
    for (const field of ['description', 'technology', 'tag', 'tags', 'url', 'deſcription']) {
      const files = { 'w.dsl': model('c = component "C" {\n!include body.dsl\n}'), 'body.dsl': `${field} "Changed"\n` }
      const { marks } = markWorkspace('w.dsl', repository(files)) as MarkedWorkspace
      expect([...marks.values()].map(({ because }) => because), field).toEqual(['amended'])
    }
  })

  it('reports a file that is not UTF-8', () => {
    const source: DslSource = { read: () => { throw new TypeError('invalid') }, list: () => undefined }
    expect(markWorkspace('w.dsl', source)).toEqual({ editable: false, reasons: ['w.dsl: not UTF-8'] })
    // And no other mistake under that name.
    expect(() => markWorkspace('w.dsl', { ...source, read: () => { throw new Error('disk') } })).toThrow('disk')
    expect(reasonsFor({ 'w.dsl': model('{\n}\nx = {\n}') })).toBe('editable')
  })

  it('reads files that include each other many times in no time', () => {
    const files: Record<string, string> = { 'w.dsl': model('!include 0.dsl'), '40.dsl': 'person "Last"\n' }
    for (let i = 0; i < 40; i++) files[`${i}.dsl`] = `!include ${i + 1}.dsl\n!include ${i + 1}.dsl\n`
    expect((markWorkspace('w.dsl', repository(files)) as MarkedWorkspace).marks.size).toBe(1)
  })

  const copyOf = (body: string) => (markWorkspace('w.dsl', repository({ 'w.dsl': model(body) })) as MarkedWorkspace).copies.get('w.dsl')
  const properties = 'properties {\nmaplespire.at.0 "w.dsl:3"\n}\n'

  it('leaves deployment alone', () => {
    expect(copyOf('deploymentEnvironment "Live" {\na -> b "Replaced"\ndeploymentNode "N" {\nn -> this\n}\n}')).toBeUndefined()
  })

  it('gives a block to a statement that has none', () => {
    expect(copyOf('!element s')).toBe(model(`!element s {\n${properties}}`))
    // `!elements` without a block changes nothing.
    expect(copyOf('!elements "element.type==Container"')).toBeUndefined()
  })

  it('turns a text block into a string, except when a string cannot say the same', () => {
    expect(copyOf('person "A" """\n  Say "hi"\n  twice\n  """')).toBe(model(`person "A" "Say \\"hi\\"\\ntwice" {\n${properties}}`))
    for (const text of ['ends with \\', 'a \\" inside']) expect(copyOf(`person "A" """\n  ${text}\n  """`)).toBeUndefined()
  })

  it('leaves alone what only looks like a declaration', () => {
    const text = 'workspace {\nviews {\ncontainer s "key"\ndynamic s {\na -> b "Step"\n}\nstyles {\nelement "Tag" {\n}\n}\n}\n}\n'
    expect((markWorkspace('w.dsl', repository({ 'w.dsl': text })) as MarkedWorkspace).copies.size).toBe(0)
  })

  it('writes a copy that is still sound, whatever the line ends and at the end of a file', () => {
    for (const nl of ['\n', '\r\n']) {
      const files = { 'w.dsl': model('a = person "A"\n!include last.dsl').replaceAll('\n', nl), 'last.dsl': `b = person "B" \\${nl}  "Two lines"` }
      const { copies } = markWorkspace('w.dsl', repository(files)) as MarkedWorkspace
      expect([...copies.keys()]).toEqual(['w.dsl', 'last.dsl'])
      for (const text of copies.values()) expect(parseDsl(text).problems).toEqual([])
      const [statement] = parseDsl(copies.get('last.dsl')!).nodes
      expect(statement).toMatchObject({ keyword: 'person', block: { nodes: [{ keyword: 'properties' }] } })
    }
  })
})
