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
import { CORPORA, goldensOf } from '../corpus.testkit'
import { parseWorkspaceJson } from '../json/parse'
import type { SzElement, SzRelationship, SzWorkspace } from '../json/types'
import { projectSzWorkspace } from './dslModel.testkit'
import { buildSyncModel, comparable, idFromDslOr, isDeleted, type IdResolver } from './syncModel'

type Shape = Record<string, unknown>
/** A shop with one container, a customer who uses it, and a deployment. */
function workspace(change: { shop?: Shape; web?: Shape; uses?: Shape; people?: Shape[]; without?: 'web' } = {}): SzWorkspace {
  const withId = (id: string) => ({ properties: { 'maplespire.id': id } })
  return parseWorkspaceJson(JSON.stringify({
    name: 'w',
    model: {
      people: [
        { id: '1', name: 'Customer', ...withId('ms-customer'), relationships: change.without === 'web' ? [] : [
          { id: '5', sourceId: '1', destinationId: '3', description: 'Uses', ...withId('ms-uses'), ...change.uses },
          { id: '6', sourceId: '1', destinationId: '2', description: 'Uses', linkedRelationshipId: '5' },
        ] },
        ...(change.people ?? []),
      ],
      softwareSystems: [{
        id: '2', name: 'Shop', group: 'Retail', ...withId('ms-shop'), ...change.shop,
        containers: change.without === 'web' ? [] : [{ id: '3', name: 'Web', ...withId('ms-web'), ...change.web }],
      }],
      customElements: [{ id: '4', name: 'Printer', ...withId('ms-printer') }],
      deploymentNodes: [
        { id: '7', name: 'Server', environment: 'Live', relationships: [{ id: '8', sourceId: '7', destinationId: '9', description: 'Copies' }] },
        { id: '9', name: 'Spare', environment: 'Live', containerInstances: change.without === 'web' ? [] : [{ id: '90', containerId: '3', environment: 'Live', instanceId: 1 }] },
      ],
    },
    views: { imageViews: [{ key: 'logo' }] },
  }))
}
const issued = () => true
const fromDsl = idFromDslOr(() => undefined, issued)
/** No file of the repository says anything more than the JSON. */
const NO_TEXT: string[] = []
const build = (sz: SzWorkspace, resolve: IdResolver = fromDsl) => buildSyncModel(sz, resolve)

describe('buildSyncModel', () => {
  it('keeps the children of a renamed system, which names as keys do not', () => {
    const before = workspace()
    const after = workspace({ shop: { name: 'Store' } })
    expect(build(after).elements).toEqual({
      ...build(before).elements,
      'ms-shop': { ...build(before).elements['ms-shop'], name: 'Store' },
    })
    expect(build(after).relationships).toEqual(build(before).relationships)

    const kept = Object.keys(projectSzWorkspace(before).elements).filter((key) => key in projectSzWorkspace(after).elements)
    expect(kept).toEqual(['person:Customer'])
  })

  it('states parents and ends as MapleSpire ids', () => {
    const { elements, relationships, problems } = build(workspace())
    expect(problems).toEqual([])
    expect(elements['ms-web']).toEqual({ type: 'container', name: 'Web', parentId: 'ms-shop', tags: [], properties: {} })
    expect(relationships).toEqual({
      'ms-uses': { sourceId: 'ms-customer', targetId: 'ms-web', description: 'Uses', tags: [], properties: {} },
    })
  })

  it('lists everything it does not carry', () => {
    expect(build(workspace()).leftOut).toEqual([
      { what: 'group', itemId: '2', label: 'Retail' },
      { what: 'customElement', itemId: '4', label: 'Printer', id: 'ms-printer' },
      { what: 'deploymentNode', itemId: '7', label: 'Server' },
      { what: 'deploymentNode', itemId: '9', label: 'Spare' },
      { what: 'containerInstance', itemId: '90', label: 'Web' },
      { what: 'impliedRelationship', itemId: '6', label: 'Customer → Shop · Uses' },
      { what: 'relationship', itemId: '8', label: 'Server → Spare · Copies' },
      { what: 'view', itemId: 'logo', label: 'logo' },
    ])
  })

  it('lists what it does not carry of an item that it carries', () => {
    const perspectives = [{ name: 'Security', description: 'TLS 1.3' }]
    const { leftOut } = build(workspace({ shop: { perspectives }, uses: { perspectives, interactionStyle: 'Asynchronous' } }))
    expect(leftOut).toEqual(expect.arrayContaining([
      { what: 'perspective', itemId: '2', label: 'Shop · Security' },
      { what: 'perspective', itemId: '5', label: 'Customer → Web · Security' },
      { what: 'interactionStyle', itemId: '5', label: 'Customer → Web · Asynchronous' },
    ]))
  })

  it('carries every field', () => {
    const fields = { description: 'd', technology: 't', url: 'https://example.com' }
    const { elements, relationships } = build(workspace({ web: fields, uses: fields }))
    expect(elements['ms-web']).toMatchObject(fields)
    expect(relationships['ms-uses']).toMatchObject(fields)
  })

  it('keeps every other property, and hides none that the author wrote', () => {
    const properties = { 'maplespire.id': 'ms-web', 'structurizr.dsl.identifier': 'web', 'maplespire.status': 'live', b: '2', a: '1' }
    expect(build(workspace({ web: { properties } })).elements['ms-web'].properties).toEqual({ a: '1', b: '2', 'maplespire.status': 'live' })
  })

  it('takes __proto__ for an id like another', () => {
    const { elements } = build(workspace({ web: { properties: { 'maplespire.id': '__proto__' } } }))
    expect(Object.keys(elements)).toContain('__proto__')
    const properties = JSON.parse('{ "maplespire.id": "ms-web", "__proto__": "x" }') as Shape
    expect(Object.keys(build(workspace({ web: { properties } })).elements['ms-web'].properties)).toEqual(['__proto__'])
  })
})

describe('ids', () => {
  const table = (ids: Record<string, string>) => idFromDslOr((item) => ids[item.id], issued)

  it('come from the binding table until they are written in the DSL', () => {
    const bare = { web: { properties: {} } }
    expect(build(workspace(bare), table({ 3: 'ms-web' })).elements['ms-web'].name).toBe('Web')
    expect(build(workspace(), table({ 3: 'ms-web' })).problems).toEqual([])
  })

  it('are reported when the DSL and the table disagree, or when nobody gave them', () => {
    const contradicted = build(workspace(), table({ 3: 'ms-before' }))
    expect(Object.keys(contradicted.elements)).toEqual(['ms-customer', 'ms-shop'])
    expect(contradicted.problems).toEqual([
      { itemId: '3', id: 'ms-web', expected: 'ms-before', reason: 'contradicted' },
      { itemId: '5', id: 'ms-uses', reason: 'depends on another problem' },
    ])
    const typo = build(workspace(), idFromDslOr(() => undefined, (id) => id !== 'ms-web'))
    expect(typo.problems[0]).toEqual({ itemId: '3', id: 'ms-web', reason: 'unknown id' })
    // On an item that the model does not carry too.
    const printer = build(workspace(), idFromDslOr(() => undefined, (id) => id !== 'ms-printer'))
    expect(printer.problems).toEqual([{ itemId: '4', id: 'ms-printer', reason: 'unknown id' }])
  })

  it('are not looked up for an implied relationship, which looks like a written one', () => {
    const now = build(workspace({ uses: { properties: {} } }), idFromDslOr(({ id }) => (['5', '6'].includes(id) ? 'ms-uses' : undefined), issued))
    expect(now.relationships).toHaveProperty('ms-uses')
    expect(now.leftOut.find(({ what }) => what === 'impliedRelationship')).toEqual({ what: 'impliedRelationship', itemId: '6', label: 'Customer → Shop · Uses' })
  })

  it('are reported when nobody knows them, and so is what depends on the item', () => {
    const model = build(workspace({ shop: { properties: {} } }))
    expect(Object.keys(model.elements)).toEqual(['ms-customer'])
    expect(model.problems).toEqual([
      { itemId: '2', reason: 'unresolved' },
      { itemId: '3', id: 'ms-web', reason: 'depends on another problem' },
      { itemId: '5', id: 'ms-uses', reason: 'depends on another problem' },
    ])
  })

  it('are read without the spaces around them', () => {
    expect(Object.keys(build(workspace({ web: { properties: { 'maplespire.id': ' ms-web ' } } })).elements)).toContain('ms-web')
  })

  it('are not guessed when written blank, even if the table has an answer', () => {
    const blank = workspace({ web: { properties: { 'maplespire.id': '  ' } } })
    expect(build(blank, table({ 3: 'ms-web' })).problems).toContainEqual({ itemId: '3', reason: 'unresolved' })
  })

  it('condemn all their carriers when duplicated, not only the later ones', () => {
    const copy = { id: '10', name: 'Copy', properties: { 'maplespire.id': 'ms-customer' } }
    const model = build(workspace({ people: [copy] }))
    expect(Object.keys(model.elements)).toEqual(['ms-shop', 'ms-web'])
    expect(model.problems.filter(({ reason }) => reason === 'duplicate').map(({ itemId }) => itemId)).toEqual(['1', '10'])
  })

  it('are shared by elements and relationships', () => {
    const model = build(workspace({ uses: { properties: { 'maplespire.id': 'ms-shop' } } }))
    expect(model.problems.filter(({ reason }) => reason === 'duplicate').map(({ itemId }) => itemId)).toEqual(['2', '5'])
  })
})

describe('isDeleted', () => {
  it('is true once the item has really gone', () => {
    const now = build(workspace({ without: 'web' }))
    expect(['ms-web', 'ms-uses', 'ms-shop'].map((id) => isDeleted(id, now, NO_TEXT))).toEqual([true, true, false])
    expect(isDeleted('ms-uses', build(workspace()), NO_TEXT)).toBe(false)
  })

  it('is false while any file still holds the id, even where the parser does not look', () => {
    const now = build(workspace({ without: 'web' }))
    expect(isDeleted('ms-web', now, ['workspace {\n}\n', '/*\nmaplespire.id "ms-web"\n*/\n'])).toBe(false)
    expect(isDeleted('ms-web', now, ['workspace {\n}\n', 'maplespire.id "ms-shop"\n'])).toBe(true)
  })

  it('is false for the id that a typing mistake replaced, and only for that one when the table knows it', () => {
    const contradicted = build(workspace({ web: { properties: { 'maplespire.id': 'ms-wbe' } } }), idFromDslOr(({ id }) => (id === '3' ? 'ms-web' : undefined), issued))
    expect(['ms-web', 'ms-wbe', 'ms-gone'].map((id) => isDeleted(id, contradicted, NO_TEXT))).toEqual([false, false, true])
    const unknown = build(workspace({ web: { properties: { 'maplespire.id': 'ms-wbe' } } }), idFromDslOr(() => undefined, (id) => id !== 'ms-wbe'))
    expect(['ms-web', 'ms-wbe', 'ms-gone'].map((id) => isDeleted(id, unknown, NO_TEXT))).toEqual([false, false, false])
  })

  it('waits for the id of a relationship between elements, custom ones included, but not of one with deployment', () => {
    const between = (sourceId: string, destinationId: string) => {
      const now = workspace({ without: 'web' })
      now.relationships.push({ ...workspace().relationships.find(({ id }) => id === '5')!, id: '20', sourceId, destinationId, properties: {} })
      return isDeleted('ms-gone', build(now), NO_TEXT)
    }
    expect(between('4', '2')).toBe(false)
    expect(between('4', '7')).toBe(true)
    expect(between('7', '4')).toBe(true)
  })

  it('is false while the item is there under a problem or outside the model', () => {
    const copy = { id: '10', name: 'Copy', properties: { 'maplespire.id': 'ms-customer' } }
    expect(isDeleted('ms-customer', build(workspace({ people: [copy] })), NO_TEXT)).toBe(false)
    const moved = workspace()
    moved.elements.find(({ id }) => id === '3')!.kind = 'customElement'
    expect(isDeleted('ms-web', build(moved), NO_TEXT)).toBe(false)
    expect(isDeleted('ms-uses', build(moved), NO_TEXT)).toBe(false)
  })

  it('is false when the author turns a person into a custom element', () => {
    const table = idFromDslOr((item) => ('kind' in item && item.kind === 'person' && item.name === 'Robot' ? 'ms-robot' : undefined), issued)
    const robot = { id: '10', name: 'Robot' }
    expect(build(workspace({ people: [robot] }), table).elements).toHaveProperty('ms-robot')
    const turned = workspace({ people: [robot] })
    turned.elements.find(({ id }) => id === '10')!.kind = 'customElement'
    const now = build(turned, table)
    expect(now.problems).toEqual([{ itemId: '10', reason: 'unresolved' }])
    expect(isDeleted('ms-robot', now, NO_TEXT)).toBe(false)
  })

  it('is false for an implied relationship that carries the id', () => {
    const now = workspace()
    now.relationships.find(({ id }) => id === '6')!.properties['maplespire.id'] = 'ms-implied'
    expect(isDeleted('ms-implied', build(now), NO_TEXT)).toBe(false)
    // It is a copy of the written one, not a second carrier.
    now.relationships.find(({ id }) => id === '6')!.properties['maplespire.id'] = 'ms-uses'
    expect(build(now).problems).toEqual([])
  })

  it('is false when part of the JSON could not be read', () => {
    const now = build(workspace({ uses: { destinationId: undefined } }))
    expect(now.unread).toEqual([expect.stringContaining('dropped relationship "5"')])
    expect(isDeleted('ms-uses', now, NO_TEXT)).toBe(false)
    // A style that matches nothing hides nothing.
    const styled = workspace({ without: 'web' })
    styled.warnings.push('element style "Person": tag had stray whitespace and matched nothing')
    expect(isDeleted('ms-web', build(styled), NO_TEXT)).toBe(true)
  })

  it('is false while any item has no id, since it could be that one', () => {
    const now = build(workspace({ web: { properties: {} } }))
    expect(isDeleted('ms-web', now, NO_TEXT)).toBe(false)
    expect(isDeleted('ms-never-seen', now, NO_TEXT)).toBe(false)
  })
})

describe('outer spaces', () => {
  const golden = goldensOf(CORPORA[0]).find(({ file }) => file === 'trailing-space.dsl')!
  const byItemId: IdResolver = ({ id }) => `ms-${id}`
  const model = build(parseWorkspaceJson(golden.json), byItemId)
  const named = (name: string) => Object.values(model.elements).filter((element) => element.name === name)

  it('are kept as written, and are not a rename', () => {
    const [customer] = named('Customer ')
    expect(customer).toBeDefined()
    expect(comparable(customer)).toEqual(comparable({ ...customer, name: 'Customer' }))
    expect(comparable(customer)).not.toEqual(comparable({ ...customer, name: 'Client' }))
    expect(customer.name).toBe('Customer ')
  })

  it('do not count in any field, and a blank one is an absent one', () => {
    const bare = { type: 'container' as const, name: 'Web', tags: [], properties: {} }
    expect(comparable({ ...bare, description: ' d ', technology: 't ', url: ' u' })).toEqual({ ...bare, description: 'd', technology: 't', url: 'u' })
    expect(comparable({ ...bare, description: ' ', technology: '' })).toEqual(bare)
    // A name made of spaces is what the author wrote, not a missing one.
    expect(build(workspace({ web: { name: '  ' } })).elements['ms-web'].name).toBe('  ')
  })

  it('distinguish two siblings for the official parser: both are kept', () => {
    expect([...named('Web  '), ...named('Web')]).toHaveLength(2)
    expect(model.problems).toEqual([])
  })

  it('do not show in the import', () => {
    expect(parseWorkspaceJson(golden.json).elements.map(({ name }) => name)).toEqual(['Customer', 'Shop', 'Web', 'Web'])
  })
})

describe.each(CORPORA)('nothing is silently missing: $name', (corpus) => {
  it('accounts for every element, relationship and view of the official parser', () => {
    const item = ({ id }: SzElement | SzRelationship) => `ms-${id}`
    for (const { file, json, refused } of goldensOf(corpus)) {
      if (refused !== undefined) continue
      const sz = parseWorkspaceJson(json)
      const model = build(sz, item)
      expect(model.problems, file).toEqual([])
      expect(model.unread, file).toEqual([])
      const left = model.leftOut.filter(({ what }) => !['group', 'perspective', 'interactionStyle'].includes(what)).length
      expect(Object.keys(model.elements).length + Object.keys(model.relationships).length + left, file)
        .toBe(sz.elements.length + sz.relationships.length + sz.views.length)
    }
  })
})
