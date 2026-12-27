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
import type { C4Object, Connection } from '../../../types'
import { separateObjectDescription, separateObjectShortDescription } from '../../objectDescription'
import { mapWorkspace } from '../json/mapWorkspace'
import { parseWorkspaceJson } from '../json/parse'
import {
  appItems, baseOfImport, compare, elsewhereOf, pairWithModel, readGit, verifyEdits,
  type AppModel, type Comparison, type Decisions, type Elsewhere, type GitRead, type SyncBase,
} from './gitSync'

interface Item { name: string; id?: string; description?: string; technology?: string; tags?: string; url?: string }
interface Container extends Item { to?: Array<{ target: string; description: string; id?: string }> }
interface System extends Item { containers?: Container[] }

/** What the official parser would give for these systems. */
function workspace(systems: System[]): string {
  let next = 1
  const ids = new Map<string, string>()
  const element = (kind: string, { name, id, description, technology, tags, url }: Item) => {
    const itemId = String(next++)
    ids.set(name, itemId)
    return {
      id: itemId, name, description, technology, url, tags: ['Element', kind, tags].filter(Boolean).join(','),
      ...(id ? { properties: { 'maplespire.id': id } } : {}),
    }
  }
  const nodes = systems.map((system) => ({
    ...element('Software System', system),
    containers: (system.containers ?? []).map((container) => ({ ...element('Container', container), to: container.to ?? [] })),
  }))
  return JSON.stringify({
    model: {
      softwareSystems: nodes.map((system) => ({
        ...system,
        containers: system.containers.map(({ to, ...container }) => ({
          ...container,
          relationships: to.map(({ target, description, id }) => ({
            id: String(next++), sourceId: container.id, destinationId: ids.get(target), description, tags: 'Relationship',
            ...(id ? { properties: { 'maplespire.id': id } } : {}),
          })),
        })),
      })),
    },
  })
}

const SHOP: System[] = [
  {
    name: 'Shop', description: 'Sells books', containers: [
      { name: 'Web', technology: 'React 18, TypeScript', tags: 'Front', to: [{ target: 'API', description: 'Calls' }] },
      { name: 'API', technology: 'Go', url: 'https://api' },
    ],
  },
  { name: 'Bank' },
]

/** Both sides of a link, with what the server does between two passes. */
class Link {
  app: AppModel = { objects: {}, connections: {}, tagSnapshots: {} }
  base: SyncBase = {}
  retired: string[] = []
  decisions: Decisions = {}
  files: Record<string, string> = { 'w.dsl': '' }

  static imported(systems = SHOP): Link {
    const link = new Link()
    const json = workspace(systems)
    let n = 0
    const plan = mapWorkspace(parseWorkspaceJson(json), { idFactory: () => `m${++n}` })
    const byId = <T extends { id: string }>(entities: T[]) => Object.fromEntries(entities.map((entity) => [entity.id, entity]))
    link.app = JSON.parse(JSON.stringify({
      objects: byId(plan.objects), connections: byId(plan.connections), tagSnapshots: Object.fromEntries(plan.tags.map((tag) => [tag.tagId, tag])),
    })) as AppModel
    const imported = Object.fromEntries([...plan.objects, ...plan.connections].map(({ id, properties }) => [properties!['structurizr.id'], id]))
    link.base = baseOfImport(link.read(json, { imported }), link.app)
    return link
  }

  read(json: string, more: { imported?: Record<string, string>; matchByName?: boolean; arrived?: boolean; elsewhere?: Elsewhere } = {}): GitRead {
    return readGit({
      files: this.files, root: 'w.dsl', json, base: this.base, app: appItems(this.app), retired: this.retired, decisions: this.decisions,
      idFor: (key) => `new:${key}`, ...more,
    })
  }

  pass(systems: System[], more: { matchByName?: boolean; arrived?: boolean; elsewhere?: Elsewhere } = {}): Comparison & { git: GitRead } {
    const json = workspace(systems)
    const git = this.read(json, more)
    const { retired, decisions, base, app } = this
    return { ...compare({ git, json, base, app, items: appItems(app), decisions, retired, elsewhere: more.elsewhere }), git }
  }

  /** Writes a pass, as the server does. */
  apply({ objects, connections, newObjects, newConnections, newTags, remove, base, retired }: Comparison): this {
    Object.assign(this.app.tagSnapshots, newTags)
    Object.assign(this.app.objects, newObjects)
    Object.assign(this.app.connections, newConnections)
    for (const [patches, entities] of [[objects, this.app.objects], [connections, this.app.connections]] as const) {
      for (const [id, { expect: old, set }] of Object.entries(patches)) {
        const entity = entities[id] as unknown as Record<string, unknown>
        for (const [key, value] of Object.entries(old)) expect(entity[key] ?? null).toEqual(value)
        for (const [key, value] of Object.entries(set)) if (value === null) delete entity[key]; else entity[key] = value
      }
    }
    for (const id of remove) { delete this.app.objects[id]; delete this.app.connections[id] }
    this.base = JSON.parse(JSON.stringify(base)) as SyncBase
    this.retired = retired
    return this
  }

  /** Answers "delete" to the question as it stands. */
  erase(id: string, systems: System[]): void {
    const { signature } = this.pass(systems).gone.find((item) => item.id === id)!
    this.decisions[`gone:${id}`] = { choice: 'delete', seen: { git: '', app: signature } }
  }

  /** The DSL with the id of each element. */
  stamped(): System[] {
    const id = ({ name }: Item) => this.object(name).id
    return SHOP.map((system) => ({
      ...system, id: id(system), containers: system.containers?.map((container) => ({ ...container, id: id(container) })),
    }))
  }

  object(name: string): C4Object {
    const found = Object.values(this.app.objects).filter((object) => object.name === name)
    expect(found.map((object) => object.name)).toEqual([name])
    return found[0]
  }

  connection(label: string): Connection {
    return Object.values(this.app.connections).find((connection) => connection.label === label)!
  }
}

const changed = (index: number, patch: Partial<System>): System[] => SHOP.map((system, at) => (at === index ? { ...system, ...patch } : system))
const containers = (patch: (container: Container) => Container) => changed(0, { containers: SHOP[0].containers!.map(patch) })

const NOTHING = { inbound: [], outbound: [], conflicts: [], gone: [], remove: [], moved: [], removedInApp: [], onlyInApp: [], newObjects: {}, newConnections: {}, objects: {}, connections: {} }

describe('one side changes', () => {
  it('sees nothing after the import, whatever the import changed in the values', () => {
    const link = Link.imported()
    expect(link.object('Web').technologyUsages).toBeDefined()
    expect(link.pass(SHOP)).toMatchObject(NOTHING)
  })

  it('writes the field that changed in Git, and only that one', () => {
    const link = Link.imported()
    const shop = link.object('Shop').id
    const pass = link.pass(changed(0, { description: 'Sells games' }))
    expect(pass.inbound).toEqual([{ id: shop, field: 'description', from: 'Sells books', to: 'Sells games' }])
    expect(pass.objects).toEqual({ [shop]: { expect: { description: 'Sells books' }, set: { description: 'Sells games' } } })
    expect(link.apply(pass).pass(changed(0, { description: 'Sells games' }))).toMatchObject(NOTHING)
  })

  it('sends the field that changed in MapleSpire, until Git has it', () => {
    const link = Link.imported()
    link.object('Shop').description = 'Sells games'
    const pass = link.pass(SHOP)
    expect(pass).toMatchObject({ ...NOTHING, outbound: [{ id: link.object('Shop').id, field: 'description', from: 'Sells books', to: 'Sells games' }] })
    expect(link.apply(pass).pass(SHOP).outbound).toHaveLength(1)
    const merged = link.pass(changed(0, { description: 'Sells games' }))
    expect(merged).toMatchObject(NOTHING)
    expect(link.apply(merged).pass(changed(0, { description: 'Sells games' }))).toMatchObject(NOTHING)
  })

  it('does not take its own change that comes back for one of Git', () => {
    const link = Link.imported()
    const shop = link.object('Shop')
    shop.description = 'First'
    link.apply(link.pass(SHOP))
    link.base[shop.id].sent = { description: 'First' }
    shop.description = 'Second'
    link.apply(link.pass(SHOP))
    const merged = changed(0, { description: 'First' })
    const pass = link.pass(merged)
    expect(pass).toMatchObject({ ...NOTHING, outbound: [{ field: 'description', from: 'First', to: 'Second' }] })
    // Only once: the same value later is a choice of someone.
    expect(link.apply(pass).base[shop.id].sent).toBeUndefined()
    expect(link.pass(changed(0, { description: 'Third' })).conflicts).toHaveLength(1)
  })

  it('forgets what it sent once Git holds something else', () => {
    const link = Link.imported()
    const shop = link.object('Shop')
    shop.description = 'First'
    link.apply(link.pass(SHOP))
    link.base[shop.id].sent = { description: 'First' }
    // The pull request was merged, then someone wrote another text, and MapleSpire took it.
    shop.description = 'Sells books'
    link.apply(link.pass(changed(0, { description: 'Other' })))
    expect(link.object('Shop').description).toBe('Other')
    expect(link.base[shop.id].sent).toBeUndefined()
    // The value that was sent, later: someone wrote it.
    link.apply(link.pass(changed(0, { description: 'First' })))
    expect(link.object('Shop').description).toBe('First')
  })

  it('takes two fields of one item, one from each side', () => {
    const link = Link.imported()
    link.object('API').name = 'Backend'
    const pass = link.pass(containers((container) => (container.name === 'API' ? { ...container, technology: 'Rust' } : container)))
    expect(pass.inbound.map(({ field, to }) => [field, to])).toEqual([['technology', 'Rust']])
    expect(pass.outbound.map(({ field, to }) => [field, to])).toEqual([['name', 'Backend']])
  })

  it('empties a field', () => {
    const link = Link.imported()
    link.apply(link.pass(containers((container) => ({ ...container, technology: undefined, url: undefined, tags: undefined }))))
    expect(link.object('API')).toMatchObject({ links: [], technologyUsageOrder: [] })
    expect(link.object('Web')).toMatchObject({ tagOrder: [], tagAssignments: {} })
    link.apply(link.pass(changed(0, { description: undefined, containers: [] })))
    expect('description' in link.object('Shop')).toBe(false)
  })
})

describe('what a field carries besides its text', () => {
  it('the order of the technologies is not a change: a model imported earlier has none', () => {
    const link = Link.imported()
    const web = link.object('Web')
    link.app.objects[web.id] = { ...web, technologyUsages: Object.fromEntries(Object.entries(web.technologyUsages!).reverse()), technologyUsageOrder: undefined }
    expect(link.pass(SHOP)).toMatchObject({ outbound: [], inbound: [], conflicts: [] })
  })

  it('a technology that stays keeps its notes and its role', () => {
    const link = Link.imported()
    const web = link.object('Web')
    const typescript = Object.values(web.technologyUsages!).find(({ snapshot }) => snapshot.name === 'TypeScript')!
    typescript.notes = 'strict'
    link.apply(link.pass(containers((container) => (container.name === 'Web' ? { ...container, technology: 'TypeScript, Vue 3' } : container))))
    const after = link.object('Web')
    expect(after.technologyUsageOrder!.map((id) => after.technologyUsages![id])).toMatchObject([
      { id: typescript.id, notes: 'strict', snapshot: { name: 'TypeScript' } }, { usedVersion: '3', snapshot: { name: 'Vue' } },
    ])
    expect(after.icon).toBe('TypeScript')
  })

  it('a tag of the catalog is used again rather than made twice', () => {
    const link = Link.imported()
    link.app.tagSnapshots.pci = { tagId: 'pci', value: 'PCI', color: 'red', groupId: 'g', groupName: 'G', catalogRevision: 1 }
    const pass = link.pass(containers((container) => (container.name === 'Web' ? { ...container, tags: 'Front,PCI' } : container)))
    expect(pass.newTags).toEqual({})
    expect(link.apply(pass).object('Web').tagOrder).toEqual(['tag-szr-front', 'pci'])
  })
})

describe('both sides change', () => {
  const inGit = changed(0, { description: 'Sells games' })
  const both = () => {
    const link = Link.imported()
    link.object('Shop').description = 'Sells toys'
    return { link, key: `field:${link.object('Shop').id}:description`, seen: { git: 'Sells games', app: 'Sells toys' } }
  }

  it('asks, and touches neither until the answer', () => {
    const { link, key } = both()
    const pass = link.pass(inGit)
    expect(pass).toMatchObject({ ...NOTHING, conflicts: [{ key, git: 'Sells games', app: 'Sells toys' }] })
    expect(link.apply(pass).pass(inGit).conflicts).toHaveLength(1)
  })

  it('takes Git', () => {
    const { link, key, seen } = both()
    link.decisions[key] = { choice: 'git', seen }
    expect(link.apply(link.pass(inGit)).object('Shop').description).toBe('Sells games')
    expect(link.pass(inGit)).toMatchObject(NOTHING)
  })

  it('takes MapleSpire, which is then sent', () => {
    const { link, key, seen } = both()
    link.decisions[key] = { choice: 'app', seen }
    link.apply(link.pass(inGit))
    link.decisions = {}
    expect(link.pass(inGit)).toMatchObject({ ...NOTHING, outbound: [{ field: 'description', from: 'Sells games', to: 'Sells toys' }] })
  })

  it('forgets an answer to other values', () => {
    const { link, key, seen } = both()
    link.decisions[key] = { choice: 'git', seen }
    link.object('Shop').description = 'Sells everything'
    expect(link.pass(inGit).conflicts).toHaveLength(1)
  })

  it('asks nothing when both wrote the same thing', () => {
    const link = Link.imported()
    link.object('Shop').description = 'Sells games'
    expect(link.apply(link.pass(inGit)).pass(inGit)).toMatchObject(NOTHING)
  })
})

describe('who is who', () => {
  const renamed = changed(0, { name: 'Store' })

  it('asks whether a new name is a renamed system, and holds what it contains', () => {
    const link = Link.imported()
    const shop = link.object('Shop').id
    const pass = link.pass(renamed)
    expect(pass.git.renames).toMatchObject([{ name: 'Store', candidates: [shop] }])
    expect(pass).toMatchObject(NOTHING)
    link.decisions[pass.git.renames[0].key] = { choice: shop }
    const same = link.pass(renamed)
    expect(same.inbound).toMatchObject([{ id: shop, field: 'name', to: 'Store' }])
    expect(same).toMatchObject({ newObjects: {}, gone: [] })
    link.decisions[pass.git.renames[0].key] = { choice: 'new' }
    const other = link.pass(renamed)
    expect(Object.values(other.newObjects).map(({ name }) => name)).toEqual(['Store', 'Web', 'API'])
    expect(other.gone).toMatchObject([{ id: shop, others: expect.objectContaining({ length: 3 }) as string[] }])
  })

  it.each(['git', 'app'] as const)('asks once who it is when both sides renamed it, and keeps the name of %s', (choice) => {
    const link = Link.imported()
    const { id } = link.object('Shop')
    link.object('Shop').name = 'Boutique'
    const { key } = link.pass(renamed).git.renames[0]
    link.decisions = { [key]: { choice: id } }
    const asked = link.pass(renamed)
    expect(asked.conflicts).toMatchObject([{ id, field: 'name', git: 'Store', app: 'Boutique' }])
    // The server forgets an answer once the pass that used it is recorded.
    link.apply(asked).decisions = {}
    const later = link.pass(renamed)
    expect(later.git.renames).toEqual([])
    expect(later.conflicts).toEqual(asked.conflicts)
    link.apply(later).decisions = { [later.conflicts[0].key]: { choice, seen: { git: 'Store', app: 'Boutique' } } }
    const settled = link.pass(renamed)
    link.apply(settled).decisions = {}
    expect(settled.outbound).toMatchObject(choice === 'app' ? [{ id, field: 'name', from: 'Store', to: 'Boutique' }] : [])
    expect(link.pass(renamed)).toMatchObject({ conflicts: [], gone: [], newObjects: {}, git: { renames: [] } })
    expect(link.app.objects[id].name).toBe(choice === 'app' ? 'Boutique' : 'Store')
  })

  it('finds it again when Git takes its first name back before the conflict is settled', () => {
    const link = Link.imported()
    const { id } = link.object('Shop')
    link.object('Shop').name = 'Boutique'
    link.decisions = { [link.pass(renamed).git.renames[0].key]: { choice: id } }
    link.apply(link.pass(renamed)).decisions = {}
    expect(link.pass(SHOP)).toMatchObject({ conflicts: [], gone: [], newObjects: {}, git: { renames: [] }, outbound: [{ id, field: 'name', from: 'Shop', to: 'Boutique' }] })
  })

  it('asks when two items here have the name that Git gives, and calls neither gone', () => {
    const link = Link.imported([{ name: 'A' }, { name: 'B' }])
    const ids = [link.object('A').id, link.object('B').id]
    for (const id of ids) link.app.objects[id].name = 'C'
    const now = [{ name: 'C', description: 'One' }]
    const asked = link.pass(now)
    expect(asked.git.renames).toMatchObject([{ name: 'C', candidates: expect.arrayContaining(ids) as string[] }])
    expect(asked).toMatchObject({ gone: [], newObjects: {}, onlyInApp: [] })
    link.decisions = { [asked.git.renames[0].key]: { choice: ids[1] } }
    const answered = link.pass(now)
    expect(answered.inbound).toMatchObject([{ id: ids[1], field: 'description', to: 'One' }])
    expect(answered.gone).toMatchObject([{ id: ids[0] }])
  })

  it('asks at the first link too, when two items here have that name', () => {
    const link = Link.imported([{ name: 'Bank' }])
    const { id } = link.object('Bank')
    link.app.objects.twin = { ...link.app.objects[id], id: 'twin' }
    link.base = {}
    const pass = link.pass([{ name: 'Bank', containers: [{ name: 'Vault' }] }], { matchByName: true })
    expect(pass.git.renames).toMatchObject([{ name: 'Bank', candidates: expect.arrayContaining([id, 'twin']) as string[] }])
    expect(pass).toMatchObject({ onlyInApp: [], newObjects: {} })
  })

  it('takes one of two relationships that say the same here', () => {
    const both = (...labels: string[]) => containers((container) => (container.to ? { ...container, to: labels.map((description) => ({ target: 'API', description })) } : container))
    const link = Link.imported(both('Reads', 'Writes'))
    const ids = [link.connection('Reads').id, link.connection('Writes').id]
    for (const id of ids) link.app.connections[id].label = 'Uses'
    const pass = link.pass(both('Uses'))
    expect(Object.keys(pass.git.items).filter((id) => ids.includes(id))).toHaveLength(1)
    expect(pass.gone).toHaveLength(1)
  })

  it('takes the exact name of an item before a close one of another', () => {
    const link = Link.imported([{ name: 'Alpha', description: 'one' }, { name: 'api', description: 'two' }])
    const [alpha, api] = [link.object('Alpha').id, link.object('api').id]
    link.object('Alpha').name = 'Mine'
    const met = [{ name: 'API', description: 'one' }, { name: 'api', description: 'two' }]
    link.decisions = { [link.pass(met).git.renames[0].key]: { choice: alpha } }
    link.apply(link.pass(met)).decisions = {}
    expect(link.pass(met).git.renames).toEqual([])
    const pass = link.pass([met[1]])
    expect(pass.git.items).toHaveProperty(api)
    expect(pass).toMatchObject({ inbound: [], gone: [{ id: alpha }] })
  })

  it('keeps the item that was recognised when a new one takes its former name', () => {
    const link = Link.imported()
    const { id } = link.object('Shop')
    link.object('Shop').name = 'Boutique'
    link.decisions = { [link.pass(renamed).git.renames[0].key]: { choice: id } }
    link.apply(link.pass(renamed)).decisions = {}
    const both = [...renamed, { name: 'Shop', description: 'Another one' }]
    for (let n = 0; n < 2; n += 1) {
      const pass = link.pass(both)
      expect(pass.conflicts).toMatchObject([{ id, git: 'Store', app: 'Boutique' }])
      expect(pass).toMatchObject({ inbound: [], gone: [], git: { renames: [] } })
      expect(Object.values(pass.newObjects).map(({ name }) => name)).toEqual(n === 0 ? ['Shop'] : [])
      link.apply(pass)
    }
  })

  it('asks once about an item that was renamed in Git and deleted here', () => {
    const link = Link.imported()
    const { id } = link.object('Bank')
    delete link.app.objects[id]
    const now = changed(1, { name: 'Lender' })
    link.decisions = { [link.pass(now).git.renames[0].key]: { choice: id } }
    // The run that asks writes too.
    const { decisions } = link
    link.decisions = {}
    link.apply(link.pass(now)).decisions = decisions
    link.apply(link.pass(now)).decisions = {}
    expect(link.pass(now)).toMatchObject({ removedInApp: [id], newObjects: {}, git: { renames: [] } })
  })

  it('does not call an id wrong when it only waits for an answer', () => {
    const { git } = Link.imported().pass(renamed)
    expect(git.renames).toHaveLength(1)
    expect(git.problems).toEqual([])
  })

  it('needs no question once the id is in the DSL', () => {
    const link = Link.imported()
    const id = (name: string) => link.object(name).id
    const stamped: System[] = [
      { ...SHOP[0], id: id('Shop'), containers: SHOP[0].containers!.map((container) => ({ ...container, id: id(container.name) })) }, { ...SHOP[1], id: id('Bank') },
    ]
    link.apply(link.pass(stamped))
    const pass = link.pass([{ ...stamped[0], name: 'Store' }, { ...stamped[1], name: 'Shop' }])
    expect(pass.inbound.map(({ from, to }) => [from, to])).toEqual([['Shop', 'Store'], ['Bank', 'Shop']])
    expect(pass.git.renames).toEqual([])
  })

  it('recognises the name that MapleSpire sent', () => {
    const link = Link.imported()
    link.object('Shop').name = 'Store'
    link.apply(link.pass(SHOP))
    const pass = link.pass(renamed)
    expect(pass.git.renames).toEqual([])
    expect(pass).toMatchObject(NOTHING)
  })

  it('follows a relationship whose label changed', () => {
    const link = Link.imported()
    const { id } = link.connection('Calls')
    const pass = link.pass(containers((container) => (container.to ? { ...container, to: [{ target: 'API', description: 'Queries' }] } : container)))
    expect(pass.inbound).toMatchObject([{ id, field: 'description', from: 'Calls', to: 'Queries' }])
    expect(pass.connections[id].set).toEqual({ label: 'Queries' })
  })

  it('refuses an id that was never given here', () => {
    const link = Link.imported()
    const pass = link.pass(changed(1, { id: 'typo' }))
    expect(pass.git.problems).toMatchObject([{ id: 'typo', reason: 'unknown id' }])
    expect(pass.newObjects).toEqual({})
  })
})

describe('items that come and go', () => {
  const more = changed(1, { containers: [{ name: 'Ledger', technology: 'PostgreSQL', tags: 'Data', to: [{ target: 'API', description: 'Notifies' }] }] })

  it('creates a new item once, under its parent, even when the run stops half way', () => {
    const link = Link.imported()
    const pass = link.pass(more)
    const [ledger] = Object.values(pass.newObjects)
    expect(ledger).toMatchObject({ name: 'Ledger', type: 'store', parentId: link.object('Bank').id })
    expect(Object.values(pass.newConnections)).toMatchObject([{ fromId: ledger.id, toId: link.object('API').id, label: 'Notifies' }])
    expect(pass.newTags).toHaveProperty('tag-szr-data')
    const stopped = link.apply({ ...pass, base: link.base }).pass(more)
    expect(stopped).toMatchObject(NOTHING)
    expect(link.apply(stopped).pass(more)).toMatchObject(NOTHING)
  })

  it('asks once before it deletes a system and all it held', () => {
    const link = Link.imported()
    const shop = link.object('Shop').id
    const pass = link.pass([SHOP[1]])
    expect(pass.gone).toHaveLength(1)
    expect(pass.gone[0]).toMatchObject({ key: `gone:${shop}`, id: shop })
    expect(pass.gone[0].others).toHaveLength(3)
    expect(pass.remove).toEqual([])
    link.erase(shop, [SHOP[1]])
    link.apply(link.pass([SHOP[1]]))
    expect(Object.values(link.app.objects).map(({ name }) => name)).toEqual(['Bank'])
    expect(link.app.connections).toEqual({})
    expect(link.pass([SHOP[1]])).toMatchObject(NOTHING)
  })

  it('deletes with a system what MapleSpire added inside, and says so first', () => {
    const link = Link.imported()
    const shop = link.object('Shop').id
    link.app.objects.mine = { ...link.object('Web'), id: 'mine', name: 'Mine', parentId: shop, properties: {} }
    link.app.connections.wire = { id: 'wire', fromId: 'mine', toId: link.object('Bank').id, type: 'solid' }
    expect(link.pass([SHOP[1]]).gone[0].others).toEqual(expect.arrayContaining(['mine', 'wire']))
    link.erase(shop, [SHOP[1]])
    link.apply(link.pass([SHOP[1]]))
    expect(Object.keys(link.app.connections)).toEqual([])
    expect(Object.values(link.app.objects).map(({ name }) => name)).toEqual(['Bank'])
  })

  it.each(['a frame', 'another system'])('does not delete with an element a relationship that MapleSpire moved to %s', (end) => {
    const link = Link.imported()
    const web = link.object('Web').id, { id } = link.connection('Calls')
    link.app.connections[id].fromId = end === 'a frame' ? 'frame' : link.object('Bank').id
    const left = changed(0, { containers: SHOP[0].containers!.slice(1) })
    // Each is asked for on its own, since neither holds the other any more.
    expect(link.pass(left).gone).toMatchObject([{ id: web, others: [] }, { id, others: [] }])
    link.erase(web, left)
    expect(link.pass(left)).toMatchObject({ remove: [web], gone: [{ id }] })
  })

  it('asks about systems that hold each other', () => {
    const link = Link.imported()
    const [shop, web] = [link.object('Shop'), link.object('Web')]
    shop.parentId = web.id
    expect(link.pass([SHOP[1]]).gone.length).toBeGreaterThan(0)
  })

  it('does not apply "delete" to what came after the question', () => {
    const link = Link.imported()
    const shop = link.object('Shop').id
    link.erase(shop, [SHOP[1]])
    link.app.objects.late = { ...link.object('Web'), id: 'late', name: 'Late', parentId: shop, properties: {} }
    const pass = link.pass([SHOP[1]])
    expect(pass.remove).toEqual([])
    expect(pass.gone).toMatchObject([{ id: shop, others: expect.arrayContaining(['late']) as string[] }])
  })

  it.each<[string, Partial<C4Object>]>([
    ['the detailed description', { description: 'Three pages' }], ['the status', { status: 'deprecated' as C4Object['status'] }], ['a property', { properties: { owner: 'Someone' } }],
  ])('does not apply "delete" to an item when %s changed since the question', (_, change) => {
    const link = Link.imported()
    const bank = link.object('Bank')
    Object.assign(bank, { shortDescription: 'Pays', description: 'Long' })
    const question = [SHOP[0]]
    link.erase(bank.id, question)
    expect(link.pass(question).remove).toEqual([bank.id])
    Object.assign(bank, change, change.properties ? { properties: { ...bank.properties, ...change.properties } } : {})
    expect(link.pass(question)).toMatchObject({ remove: [], gone: [{ id: bank.id }] })
  })

  it('does not offer to delete a system while Git holds elsewhere what MapleSpire keeps inside', () => {
    const link = Link.imported()
    const [shop, bank] = link.stamped()
    link.apply(link.pass([shop, bank]))
    const left = [{ ...bank, containers: [{ ...shop.containers![0], to: [] }] }]
    link.decisions[`gone:${shop.id}`] = { choice: 'delete' }
    const pass = link.pass(left)
    expect(pass).toMatchObject({ gone: [], remove: [], moved: [{ id: link.object('Web').id, name: 'Web' }] })
    link.apply(pass)
    // Moved by hand: the system can go.
    link.object('Web').parentId = bank.id
    expect(link.pass(left)).toMatchObject({ moved: [], gone: [{ id: shop.id }] })
  })

  it('creates nothing inside what MapleSpire deleted', () => {
    const link = Link.imported()
    const { id } = link.object('Shop')
    for (const other of ['Web', 'API']) delete link.app.objects[link.object(other).id]
    link.app.connections = {}
    delete link.app.objects[id]
    const more = changed(0, { containers: [...SHOP[0].containers!, { name: 'New', to: [{ target: 'Bank', description: 'Pays' }] }] })
    expect(link.pass(more)).toMatchObject({ newObjects: {}, newConnections: {}, moved: [{ name: 'New' }, { name: 'Pays' }] })
  })

  it('takes back an item that was kept here, when Git has it again', () => {
    const link = Link.imported()
    const bank = link.object('Bank').id
    link.decisions[`gone:${bank}`] = { choice: 'keep' }
    link.apply(link.pass([SHOP[0]]))
    link.decisions = {}
    const pass = link.pass(SHOP)
    expect(pass.newObjects).toEqual({})
    expect(pass.base[bank]).toBeDefined()
  })

  it('still sees what left Git when the DSL has a custom element', () => {
    const link = Link.imported()
    const json = JSON.parse(workspace([SHOP[0]])) as { model: Record<string, unknown> }
    json.model.customElements = [{ id: '99', name: 'Robot', tags: 'Element' }]
    const git = link.read(JSON.stringify(json))
    const { app, base, decisions, retired } = link
    expect(compare({ git, json: JSON.stringify(json), base, app, items: appItems(app), decisions, retired }).gone).toMatchObject([{ id: link.object('Bank').id }])
  })

  it('knows a relationship without a description that it already created', () => {
    const link = Link.imported()
    const more = containers((container) => (container.name === 'API' ? { ...container, to: [{ target: 'Bank', description: '' }] } : container))
    const json = JSON.parse(workspace(more)) as { model: { softwareSystems: Array<{ containers: Array<{ relationships: Array<{ technology?: string }> }> }> } }
    json.model.softwareSystems[0].containers[1].relationships[0].technology = 'HTTPS'
    const run = () => {
      const text = JSON.stringify(json)
      const { app, base, decisions, retired } = link
      return compare({ git: link.read(text), json: text, base, app, items: appItems(app), decisions, retired })
    }
    const before = link.base
    const pass = run()
    expect(Object.values(pass.newConnections)).toMatchObject([{ label: 'HTTPS' }])
    link.apply({ ...pass, base: before })
    expect(run().newConnections).toEqual({})
  })

  it('does not send back the spelling that a tag has here', () => {
    const link = Link.imported()
    const more = [...SHOP, { name: 'Mail', tags: 'front' }]
    link.apply(link.pass(more))
    expect(link.pass(more)).toMatchObject(NOTHING)
  })

  it('keeps the spelling that Git gives a tag, whatever it is here', () => {
    const tagged = changed(1, { tags: 'FRONT' })
    const link = Link.imported(tagged)
    const bank = link.object('Bank')
    const [frontId] = bank.tagOrder!
    // Another workspace named the tag first.
    link.app.tagSnapshots[frontId] = { ...link.app.tagSnapshots[frontId], value: 'Front' }
    expect(link.pass(tagged)).toMatchObject(NOTHING)
    link.app.tagSnapshots.mine = { ...link.app.tagSnapshots[frontId], tagId: 'mine', value: 'New' }
    bank.tagOrder!.push('mine')
    expect(link.pass(tagged).outbound).toMatchObject([{ id: bank.id, field: 'tags', from: 'FRONT', to: 'FRONT,New' }])
  })

  it('stops following what the user keeps', () => {
    const link = Link.imported()
    link.decisions[`gone:${link.object('Bank').id}`] = { choice: 'keep' }
    link.apply(link.pass([SHOP[0]]))
    link.object('Bank').description = 'Ours now'
    expect(link.pass([SHOP[0]])).toMatchObject(NOTHING)
  })

  it('does not call an item gone while a file still holds its id', () => {
    const link = Link.imported()
    const bank = link.object('Bank').id
    link.apply(link.pass(changed(1, { id: bank })))
    link.files['w.dsl'] = `// maplespire.id "${bank}"`
    expect(link.pass([SHOP[0]]).gone).toEqual([])
    link.files['w.dsl'] = ''
    expect(link.pass([SHOP[0]]).gone).toHaveLength(1)
  })

  it('names what MapleSpire alone has, and what it no longer has', () => {
    const link = Link.imported()
    link.app.objects.mine = { ...link.object('Bank'), id: 'mine', name: 'Mine', properties: {} }
    const bank = link.object('Bank').id
    delete link.app.objects[bank]
    expect(link.pass(SHOP)).toMatchObject({ onlyInApp: ['mine'], removedInApp: [bank], newObjects: {}, inbound: [] })
  })
})

describe('first link of a model that already exists', () => {
  it('pairs by name, creates the rest and asks about what differs', () => {
    const link = Link.imported()
    link.base = {}
    link.object('Bank').name = 'BANK '
    link.object('Shop').description = 'Sells toys'
    const { id } = link.object('API')
    delete link.app.objects[id]
    const pass = link.pass(SHOP, { matchByName: true })
    expect(Object.values(pass.newObjects).map(({ name }) => name)).toEqual(['API'])
    expect(pass.conflicts.map(({ field, git, app }) => [field, git, app])).toEqual([
      ['description', 'Sells books', 'Sells toys'], ['name', 'Bank', 'BANK '],
    ])
    expect(link.apply(pass).pass(SHOP).conflicts).toHaveLength(2)
  })
})

describe('the two descriptions of an object', () => {
  const written = (link: Link, change: (object: C4Object) => Partial<C4Object>) => { Object.assign(link.object('Shop'), change(link.object('Shop'))); return link }
  it('sends the one that the shape shows, as the side panel writes it', () => {
    const link = written(Link.imported(), (shop) => separateObjectShortDescription(shop, 'Sells toys'))
    expect(link.pass(SHOP).outbound.map(({ field, to }) => [field, to])).toEqual([['description', 'Sells toys']])
  })
  it('keeps the detailed documentation in MapleSpire', () => {
    const link = written(Link.imported(), (shop) => separateObjectDescription(shop, '# All about the shop'))
    const pass = link.pass(SHOP)
    expect([pass.outbound, pass.conflicts]).toEqual([[], []])
    const changedSystems = SHOP.map((system) => (system.name === 'Shop' ? { ...system, description: 'Sells toys' } : system))
    link.apply(link.pass(changedSystems))
    expect(link.object('Shop')).toMatchObject({ shortDescription: 'Sells toys', description: '# All about the shop' })
    expect(link.pass(changedSystems)).toMatchObject({ outbound: [], inbound: [], conflicts: [] })
  })
  it('knows the detailed one in a DSL that MapleSpire exported', () => {
    const link = written(Link.imported(), ({ description }) => ({ shortDescription: 'In short', description }))
    link.base = {}
    const pass = link.pass(SHOP, { matchByName: true })
    expect([pass.outbound, pass.conflicts]).toEqual([[], []])
    expect(link.apply(pass).pass(SHOP)).toMatchObject({ outbound: [], inbound: [], conflicts: [] })
  })
})

describe('a model that was not read in full', () => {
  it('says that nothing is gone', () => {
    const link = Link.imported()
    const json = workspace([SHOP[1]])
    const { retired, decisions, base, app } = link
    const gone = (git: ReturnType<typeof link.read>) => compare({ git, json, base, app, items: appItems(app), decisions, retired }).gone
    expect(gone(link.read(json))).not.toEqual([])
    expect(gone({ ...link.read(json), unread: ['model: a part'] })).toEqual([])
  })
})

describe('the check of what the official parser reads after the edits', () => {
  const edit = (value: string) => [{ id: 'x', itemId: '1', field: 'description' as const, value }]
  it('accepts the edit and refuses anything else', () => {
    const before = workspace(SHOP), after = workspace(changed(0, { description: 'New' }))
    expect(verifyEdits(before, after, edit('New'))).toEqual([])
    expect(verifyEdits(before, after, edit('Other'))).not.toEqual([])
    expect(verifyEdits(before, before, edit('New'))).not.toEqual([])
    expect(verifyEdits(before, workspace(changed(0, { description: 'New', url: 'https://x' })), edit('New'))).not.toEqual([])
    expect(verifyEdits(before, workspace([...changed(0, { description: 'New' }), { name: 'More' }]), edit('New'))).not.toEqual([])
  })
})

describe('several workspaces in one model', () => {
  const idOf = (link: Link, name: string) => [...Object.values(link.app.objects), ...Object.values(link.app.connections)]
    .find((item) => ('name' in item ? item.name : item.label) === name)!.id
  const pair = (link: Link, systems: System[]) => {
    const json = workspace(systems)
    const known = pairWithModel({ files: link.files, root: 'w.dsl', json, app: link.app, idFor: (key) => `new:${key}` })
    const names = Object.fromEntries((JSON.parse(json) as { model: { softwareSystems: Array<{ id: string; name: string; containers: Array<{ id: string; name: string; relationships: Array<{ id: string; description: string }> }> }> } })
      .model.softwareSystems.flatMap((system) => [system, ...system.containers, ...system.containers.flatMap(({ relationships }) => relationships.map(({ id, description }) => ({ id, name: description })))])
      .map(({ id, name }) => [id, name]))
    return Object.fromEntries(Object.entries(known).map(([id, there]) => [names[id], there]))
  }

  it('pairs an item by its id or by its name and place, a relationship by its words too', () => {
    const link = Link.imported()
    const [shop, web, api, calls] = ['Shop', 'Web', 'API', 'Calls'].map((name) => idOf(link, name))
    const other = (description: string): System[] => [
      { name: 'Store', id: shop, containers: [{ name: 'Web', to: [{ target: 'API', description }] }, { name: 'API' }, { name: 'Search' }] },
      { name: 'Web' },
    ]
    expect(pair(link, other('Calls'))).toEqual({ Store: shop, Web: web, API: api, Calls: calls })
    expect(pair(link, other('Warms up'))).toEqual({ Store: shop, Web: web, API: api })
  })

  it('leaves open what the two files say differently', () => {
    const link = Link.imported()
    const bank = idOf(link, 'Bank')
    const git = link.read(workspace([{ name: 'Bank', description: 'Keeps money', technology: '' }]), { imported: { 1: bank } })
    const empty = { objects: {}, connections: {}, tagSnapshots: {} }
    expect(baseOfImport(git, empty, [bank], link.app)[bank].open).toEqual(['description'])
    // An item that is neither in the plan nor among those it found was not there: the comparison creates it.
    expect(baseOfImport(git, empty, [], link.app)).toEqual({})
  })

  it('takes the tag that is already there for the one that an import brought', () => {
    const link = Link.imported()
    const bank = link.object('Bank')
    const plan = { objects: { [bank.id]: { ...bank, tagOrder: ['t'] } }, connections: {}, tagSnapshots: { t: { ...Object.values(link.app.tagSnapshots)[0], tagId: 't', value: 'a b' } } }
    const app = { ...plan, tagSnapshots: { t: { ...plan.tagSnapshots.t, value: 'A-B' } } }
    const git = link.read(workspace([{ name: 'Bank', tags: 'a b' }]), { imported: { 1: bank.id } })
    expect(baseOfImport(git, plan, [], app)[bank.id]).toMatchObject({ git: { tags: 'a b' }, app: { tags: 'A-B' } })
  })

  it('says nothing of an item that another workspace holds, and asks once nobody does', () => {
    const link = Link.imported()
    const bank = idOf(link, 'Bank')
    const without = SHOP.slice(0, 1)
    const elsewhere = elsewhereOf([{ [bank]: link.base[bank] }])
    const held = link.pass(without, { elsewhere })
    expect(held).toMatchObject({ gone: [], onlyInApp: [], remove: [] })
    expect(held.base[bank]).toBeUndefined()
    expect(link.pass(without).gone.map(({ id }) => id)).toEqual([bank])
  })

  it('does not ask to delete a system that holds an item of another workspace', () => {
    const link = Link.imported()
    const [shop, web] = [idOf(link, 'Shop'), idOf(link, 'Web')]
    expect(link.pass(SHOP.slice(1)).gone.map(({ id }) => id)).toContain(shop)
    const { gone, remove } = link.pass(SHOP.slice(1), { elsewhere: elsewhereOf([{ [web]: link.base[web] }]) })
    expect(gone.map(({ id }) => id)).not.toContain(shop)
    expect(remove).toEqual([])
  })

  it('knows an item under the id that its own file gives it', () => {
    const item = Link.imported().base
    const [id] = Object.keys(item)
    expect(elsewhereOf([{ [id]: { ...item[id], alias: 'written' } }])).toEqual({ [id]: id, written: id })
  })

  it('takes a new relationship for the one that MapleSpire has with the same words, and creates another', () => {
    const link = Link.imported()
    const calls = idOf(link, 'Calls')
    delete link.base[calls]
    expect(link.pass(SHOP)).toMatchObject({ newConnections: {}, git: { renames: [] } })
    expect(link.pass(SHOP).base[calls]).toBeDefined()
    const [shop, bank] = SHOP
    const added = link.pass([{ ...shop, containers: [{ ...shop.containers![0], to: [{ target: 'API', description: 'Warms up' }] }, shop.containers![1]] }, bank])
    expect(Object.values(added.newConnections)).toMatchObject([{ label: 'Warms up' }])
    expect(added.git.renames).toEqual([])
  })
})

describe('which item is which', () => {
  const pair = (one: string, other: string): System[] => [{ name: one, description: 'The first' }, { name: other, description: 'The second' }]
  describe.each([['takes the former name of the other', 'Legacy API', 'API'], ['swaps names with the other', 'API v2', 'API']])('two systems, when one %s in MapleSpire', (_what, one, other) => {
    const sent = () => {
      const link = Link.imported(pair('API', 'API v2'))
      const [first, second] = [link.object('API'), link.object('API v2')]
      first.name = one
      second.name = other
      const { outbound } = link.pass(pair('API', 'API v2'))
      link.apply(link.pass(pair('API', 'API v2')))
      for (const { id, field, to } of outbound) link.base[id].sent = { [field]: to } // as the server does
      return { link, ids: [first.id, second.id] }
    }

    it('stay themselves once Git has the names that were sent', () => {
      const { link, ids } = sent()
      const pass = link.pass(pair(one, other), { arrived: true })
      expect(pass).toMatchObject({ ...NOTHING, git: { renames: [] } })
      expect(ids.map((id) => pass.base[id].git.name)).toEqual([one, other])
    })

    it('stay themselves while the pull request is open', () => {
      const { link, ids } = sent()
      const pass = link.pass(pair('API', 'API v2'), { arrived: false })
      expect(pass).toMatchObject({ inbound: [], conflicts: [], gone: [], git: { renames: [] } })
      expect(pass.outbound.map(({ id, to }) => [id, to])).toEqual([[ids[0], one], [ids[1], other]])
    })
  })

  it('stay themselves when someone took back what was sent before it was read', () => {
    const link = Link.imported(pair('API', 'API v2'))
    const [first, second] = [link.object('API'), link.object('API v2')]
    first.name = 'Legacy API'
    second.name = 'API'
    link.base[first.id].sent = { name: 'Legacy API' }
    link.base[second.id].sent = { name: 'API' }
    const pass = link.pass(pair('API', 'API v2'), { arrived: true })
    expect(pass).toMatchObject({ inbound: [], conflicts: [], gone: [], git: { renames: [] } })
    expect([first.id, second.id].map((id) => pass.base[id].git.name)).toEqual(['API', 'API v2'])
  })

  it('knows an item by the name it was met under when only its description was sent', () => {
    const link = Link.imported([{ name: 'Shop' }])
    const { id } = link.object('Shop')
    link.object('Shop').name = 'Boutique'
    link.decisions = { [link.pass([{ name: 'Store' }]).git.renames[0].key]: { choice: id } }
    link.apply(link.pass([{ name: 'Store' }])).decisions = {}
    link.base[id].sent = { description: 'Sells' }
    const pass = link.pass([{ name: 'Store', description: 'Sells' }, { name: 'Shop' }], { arrived: true })
    expect(pass.git.items[id].text.name).toBe('Store')
    expect(Object.values(pass.newObjects).map(({ name }) => name)).toEqual(['Shop'])
  })

  it('does not bring back what was deleted here when a new item takes the words it had for a while', () => {
    const link = Link.imported([{ name: 'Shop' }, { name: 'Bank' }])
    const { id } = link.object('Bank')
    delete link.app.objects[id]
    link.decisions = { [link.pass([{ name: 'Shop' }, { name: 'Lender' }]).git.renames[0].key]: { choice: id } }
    link.apply(link.pass([{ name: 'Shop' }, { name: 'Lender' }])).decisions = {}
    link.apply(link.pass([{ name: 'Shop' }, { name: 'Bank' }]))
    const pass = link.pass([{ name: 'Shop' }, { name: 'Bank' }, { name: 'Lender' }])
    expect(pass.removedInApp).toEqual([id])
    expect(Object.values(pass.newObjects).map(({ name }) => name)).toEqual(['Lender'])
  })

  it('says something of an item of Git that two items of the model may be', () => {
    const link = Link.imported([{ name: 'Shop' }, { name: 'Bank' }])
    link.app.objects.twin = { ...link.object('Shop'), id: 'twin' }
    link.base = {}
    const { git } = link.pass([{ name: 'Shop' }, { name: 'Bank' }], { matchByName: true })
    expect(git.renames).toMatchObject([{ name: 'Shop', candidates: expect.objectContaining({ length: 2 }) as string[] }])
  })

  it('does not ask to delete two systems while Git holds one under the name of both', () => {
    const link = Link.imported(pair('API', 'API v2'))
    for (const object of Object.values(link.app.objects)) object.name = 'Gateway'
    const { git, gone } = link.pass([{ name: 'Gateway', description: 'The first' }])
    expect(gone).toEqual([])
    expect(git.renames).toMatchObject([{ name: 'Gateway', candidates: expect.objectContaining({ length: 2 }) as string[] }])
  })

  it('forgets the name it was met under once the user settled it', () => {
    const link = Link.imported([{ name: 'Shop' }])
    const { id } = link.object('Shop')
    link.object('Shop').name = 'Boutique'
    const store = [{ name: 'Store' }]
    link.decisions = { [link.pass(store).git.renames[0].key]: { choice: id } }
    const asked = link.pass(store)
    link.apply(asked).decisions = { [asked.conflicts[0].key]: { choice: 'app', seen: { git: 'Store', app: 'Boutique' } } }
    link.apply(link.pass(store)).decisions = {}
    link.apply(link.pass([{ name: 'Boutique' }]))
    const pass = link.pass([{ name: 'Boutique' }, { name: 'Store' }])
    expect(pass.git.items[id].text.name).toBe('Boutique')
    expect(Object.values(pass.newObjects).map(({ name }) => name)).toEqual(['Store'])
  })

  it('knows an item by the name it was met under before its first one, taken by a new system', () => {
    const link = Link.imported([{ name: 'Shop' }])
    const { id } = link.object('Shop')
    link.object('Shop').name = 'Boutique'
    link.decisions = { [link.pass([{ name: 'Store' }]).git.renames[0].key]: { choice: id } }
    link.apply(link.pass([{ name: 'Store' }])).decisions = {}
    const pass = link.pass([{ name: 'Store' }, { name: 'Shop' }])
    expect(pass.conflicts).toMatchObject([{ id, git: 'Store', app: 'Boutique' }])
    expect(Object.values(pass.newObjects).map(({ name }) => name)).toEqual(['Shop'])
  })

  it('knows a relationship reworded on both sides when another one takes its first words', () => {
    const calls = (...words: string[]) => containers((container) => (container.to ? { ...container, to: words.map((description) => ({ target: 'API', description })) } : container))
    const link = Link.imported()
    const { id } = link.connection('Calls')
    link.connection('Calls').label = 'Appelle'
    link.apply(link.pass(calls('Asks')))
    const pass = link.pass(calls('Asks', 'Calls'))
    expect(pass.conflicts).toMatchObject([{ id, git: 'Asks', app: 'Appelle' }])
    expect(Object.values(pass.newConnections).map(({ label }) => label)).toEqual(['Calls'])
  })

  it('still says that an id is written twice, and what depends on it', () => {
    const link = Link.imported()
    const { id } = link.object('Shop')
    const { git } = link.pass([{ ...SHOP[0], id }, { name: 'Bank', id }])
    expect(git.problems.map(({ reason }) => reason).sort()).toEqual(['depends on another problem', 'depends on another problem', 'depends on another problem', 'duplicate', 'duplicate'])
  })
})
