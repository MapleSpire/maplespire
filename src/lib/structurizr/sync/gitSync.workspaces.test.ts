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

/** Several workspaces over one model, from their import to the next runs, with what the official parser adds: implied relationships, deployments. */

import { describe, expect, it } from 'vitest'
import type { C4Object, Connection, TagSnapshot } from '../../../types'
import { runStructurizrPipeline } from '../../import/serverPipeline'
import type { AppModel, Decisions, SyncBase } from './gitSync'
import { runSync } from './serverSync'

interface Written { name: string; id?: string; containers?: Written[] }
type Arrow = readonly [from: string, to: string, description?: string, technology?: string]

/** As the parser gives it: numbered from 1, each arrow between containers repeated for their systems. */
function json(systems: Written[], arrows: Arrow[] = [], { deployed = [] as string[], implied = true } = {}): string {
  let count = 0
  const next = () => String(count += 1)
  const node = ({ name, id }: Written) => ({ id: next(), name, ...(id ? { properties: { 'maplespire.id': id } } : {}), relationships: [] as Array<Record<string, unknown>> })
  const parents = new Map<string, string>(), all = new Map<string, ReturnType<typeof node>>()
  const softwareSystems = systems.map((system) => {
    const made = node(system)
    all.set(system.name, made)
    return { ...made, containers: (system.containers ?? []).map((container) => {
      const inner = node(container)
      all.set(container.name, inner)
      parents.set(container.name, system.name)
      return inner
    }) }
  })
  const drawn = new Set<string>()
  for (const [from, to, description, technology] of arrows) {
    const id = next()
    const add = (source: string, target: string, more: Record<string, string>) => {
      drawn.add(`${source}>${target}`)
      all.get(source)!.relationships.push({ sourceId: all.get(source)!.id, destinationId: all.get(target)!.id, description, technology, ...more })
    }
    add(from, to, { id })
    const [source, target] = [parents.get(from) ?? from, parents.get(to) ?? to]
    for (const [a, b] of implied && source !== target ? [[from, target], [source, to], [source, target]] : []) {
      if (!drawn.has(`${a}>${b}`)) add(a, b, { id: next(), linkedRelationshipId: id })
    }
  }
  const deploymentNodes = deployed.length === 0 ? [] : [{
    id: next(), name: 'Server', environment: 'Live',
    softwareSystemInstances: deployed.map((name) => ({ id: next(), softwareSystemId: all.get(name)!.id, instanceId: 1, environment: 'Live' })),
  }]
  return JSON.stringify({ name: 'w', model: { softwareSystems, deploymentNodes } })
}

class Version {
  app: AppModel = { objects: {}, connections: {}, tagSnapshots: {} }
  links: Record<string, { base: SyncBase; retired: string[]; decisions: Decisions }> = {}

  private run<T>(link: string, work: (idFor: (key: string) => string, others: SyncBase[]) => T): T {
    return work((key) => `${link}:${key}`, Object.entries(this.links).filter(([other]) => other !== link).map(([, { base }]) => base))
  }

  async import(link: string, text: string): Promise<void> {
    const commit = { files: { 'w.dsl': '' }, root: 'w.dsl', json: text }
    const known = this.run(link, (idFor, others) => runSync('known', { ...commit, app: this.app, others }, idFor))
    let count = 0
    const plan = await runStructurizrPipeline(text, { format: 'structurizr-json', known, idFactory: () => `${link}${count += 1}` })
    const by = <T extends { id: string }>(entities: T[]) => Object.fromEntries(entities.map((entity) => [entity.id, entity]))
    const written: AppModel = {
      objects: by(plan.objects as C4Object[]), connections: by(plan.connections as Connection[]), tagSnapshots: Object.fromEntries(plan.tags.map((tag) => [tag.tagId, tag as TagSnapshot])),
    }
    this.app = { objects: { ...this.app.objects, ...written.objects }, connections: { ...this.app.connections, ...written.connections }, tagSnapshots: { ...written.tagSnapshots, ...this.app.tagSnapshots } }
    this.links[link] = { base: this.run(link, (idFor) => runSync('imported', { ...commit, plan: written, known, app: this.app }, idFor)), retired: [], decisions: {} }
  }

  pass(link: string, text: string) {
    const { git, comparison } = this.run(link, (idFor, others) => runSync('pass', { files: { 'w.dsl': '' }, root: 'w.dsl', json: text, app: this.app, others, ...this.links[link] }, idFor))
    this.links[link] = { base: comparison.base, retired: comparison.retired, decisions: {} }
    for (const [id, { set }] of Object.entries(comparison.connections)) Object.assign(this.app.connections[id], set)
    for (const id of comparison.remove) {
      delete this.app.objects[id]
      delete this.app.connections[id]
    }
    return { ...comparison, renames: git.renames }
  }

  names = () => Object.values(this.app.objects).filter(({ properties }) => !properties?.['structurizr.environment']).map(({ name }) => name).sort()
  arrows = () => Object.values(this.app.connections).map(({ fromId, toId, label }) => `${this.app.objects[fromId].name} ${label} ${this.app.objects[toId].name}`).sort()
}

const SHOP = { name: 'Shop', containers: [{ name: 'Web' }] }, BANK = { name: 'Bank', containers: [{ name: 'API' }] }
const QUIET = { inbound: [], outbound: [], conflicts: [], gone: [], remove: [], renames: [], newObjects: {}, newConnections: {} }

describe('several workspaces, from their import on', () => {
  it('finds an item by the id that the repository gives it, renamed here since', async () => {
    const version = new Version()
    const text = json([{ name: 'Billing', id: 'x1', containers: [{ name: 'Web', id: 'x2' }] }])
    await version.import('a', text)
    Object.values(version.app.objects).find(({ name }) => name === 'Billing')!.name = 'Invoicing'
    await version.import('b', text)
    expect(version.names()).toEqual(['Invoicing', 'Web'])
  })

  it('takes a system for itself, not for its copy in a deployment', async () => {
    const version = new Version()
    await version.import('a', json([{ name: 'Bank' }], [], { deployed: ['Bank'] }))
    await version.import('b', json([BANK]))
    expect(version.names()).toEqual(['API', 'Bank'])
    // Nor does a question offer the copy.
    const other = new Version()
    await other.import('a', json([{ name: 'Bank' }], [], { deployed: ['Bank'] }))
    await other.import('b', json([{ name: 'Shop' }]))
    expect(other.pass('b', json([{ name: 'Shop' }, { name: 'Bank' }])).renames).toMatchObject([{ name: 'Bank', candidates: [expect.any(String)] }])
  })

  it('shares an implied relationship with the one that it repeats, and only then', async () => {
    const version = new Version()
    const text = json([SHOP, BANK], [['Web', 'API', 'Uses']])
    await version.import('a', text)
    const arrows = version.arrows()
    await version.import('b', text)
    expect(version.arrows()).toEqual(arrows)
    // Another container of the shop: what it implies is its own, and stays when the first one goes.
    const own = new Version()
    await own.import('a', text)
    const mobile = json([{ name: 'Shop', containers: [{ name: 'Mobile' }] }, BANK], [['Mobile', 'API', 'Uses']])
    await own.import('b', mobile)
    const without = json([SHOP, BANK])
    const [question] = own.pass('a', without).gone
    own.links.a.decisions[question.key] = { choice: 'delete', seen: { git: '', app: question.signature } }
    own.pass('a', without)
    expect(own.arrows()).toEqual(['Mobile Uses API', 'Mobile Uses Bank', 'Shop Uses API', 'Shop Uses Bank'])
    expect(own.pass('b', mobile)).toMatchObject(QUIET)
  })

  it('tells apart two workspaces whose relationships have the same number', async () => {
    const version = new Version()
    await version.import('a', json([SHOP, BANK], [['Web', 'API', 'Reads']], { implied: false }))
    await version.import('b', json([SHOP, BANK], [['Web', 'API', 'Writes']]))
    expect(version.pass('a', json([SHOP, BANK])).gone).toMatchObject([{ others: [] }])
  })

  it('does not take the relationship of a file for one that another file implies', async () => {
    const version = new Version()
    const systems = json([{ name: 'Shop' }, { name: 'Bank' }], [['Shop', 'Bank', 'Uses']])
    await version.import('a', json([SHOP, BANK], [['Web', 'API', 'Uses']]))
    await version.import('b', systems)
    version.pass('a', json([SHOP, BANK], [['Web', 'API', 'Pays through']]))
    expect(version.pass('b', systems)).toMatchObject(QUIET)
    expect(version.pass('a', json([SHOP, BANK])).gone).toHaveLength(1)
  })

  it('follows a relationship to the words that it now has, when they are there', async () => {
    const version = new Version()
    const systems = [{ name: 'Shop' }, { name: 'Bank' }]
    const both = json(systems, [['Shop', 'Bank', 'Uses'], ['Shop', 'Bank', 'Calls']])
    await version.import('a', both)
    await version.import('b', json(systems, [['Shop', 'Bank', 'Uses']]))
    expect(version.pass('b', json(systems, [['Shop', 'Bank', 'Calls']]))).toMatchObject(QUIET)
    expect(version.arrows()).toEqual(['Shop Calls Bank', 'Shop Uses Bank'])
    expect(version.pass('a', both)).toMatchObject(QUIET)
  })

  it('knows a relationship that has only a technology, or another case', async () => {
    const version = new Version()
    const text = json([SHOP, BANK], [['Web', 'API', undefined, 'HTTPS']], { implied: false })
    await version.import('a', text)
    await version.import('b', text)
    expect(version.arrows()).toEqual(['Web HTTPS API'])
    expect([version.pass('a', text), version.pass('b', text)]).toMatchObject([QUIET, QUIET])
    const cased = new Version()
    await cased.import('a', json([SHOP, BANK], [['Web', 'API', 'Uses']], { implied: false }))
    await cased.import('b', json([SHOP, BANK], [['Web', 'API', 'uses']], { implied: false }))
    expect(cased.arrows()).toEqual(['Web Uses API'])
  })
})
