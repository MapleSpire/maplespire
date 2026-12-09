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

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { C4Object, Connection, Group } from '../../types'
import type { DiagramDoc } from '../automerge/types'
import type { ModelQuery } from '../modelQuery/types'

// a single-diagram
// share made right after opening a summary diagram PERSISTED a snapshot whose
// diagram listed two systems and whose model held one — the resident store had
// not loaded the other yet. The viewer drew one shape until the watcher
// republished, and a pinned link would have kept it so.
const h = vi.hoisted(() => ({
  doc: null as unknown,
  others: {} as Record<string, unknown>,
  serverReadModel: false,
  workspace: 'landscapeId=L&versionId=V',
}))
vi.mock('../automerge/bridge', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../automerge/bridge')>()),
  getActiveDiagramHandle: () => ({ doc: () => h.doc }),
}))
vi.mock('../automerge/repo', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../automerge/repo')>()),
  // No monolithic model: the whole-landscape path pages the server.
  getRootHandle: async () => ({ doc: () => ({}) }),
  getRegistryShardHandles: async () => [{
    doc: () => ({ diagrams: Object.fromEntries(Object.keys(h.others).map((id) => [id, { id, name: id, type: 'context', docUrl: `doc:${id}` }])) }),
  }],
  findDiagramHandle: async (url: string) => ({ doc: () => h.others[url.slice(4)] }),
}))
vi.mock('../modelQuery/pageAllComplete', () => ({ pageAllComplete: async () => [] }))
vi.mock('../modelQuery/tierFlag', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../modelQuery/tierFlag')>()),
  isServerReadModelEnabled: () => h.serverReadModel,
}))
vi.mock('../modelQuery/workspaceParams', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../modelQuery/workspaceParams')>()),
  workspaceSearchParams: () => new URLSearchParams(h.workspace),
}))

const { buildShareSnapshot, completeReferencedEntities } = await import('./snapshot')
const { useModelStore } = await import('../../stores/modelStore')
const { __setModelQueryForTest, residentModelQuery } = await import('../modelQuery')
const { __setServerFetchForTest } = await import('../modelQuery/server')

const obj = (id: string): C4Object => ({
  id, name: `name of ${id}`, type: 'system', position: { x: 0, y: 0 }, size: { width: 160, height: 100 },
  tagAssignments: {}, tagOrder: [], scope: 'internal', status: 'live', properties: {},
} as C4Object)
const group = (id: string): Group => ({ id, name: `group ${id}`, color: '#ccc' } as Group)
const conn = (id: string, from: string, to: string): Connection => ({ id, sourceId: from, targetId: to, label: '' } as unknown as Connection)
const diagramDoc = (objectIds: string[], extra: Partial<Record<'connectionIds' | 'groupIds', string[]>> = {}) => ({
  name: 'd', type: 'context', objectIds, connectionIds: extra.connectionIds ?? [], groupIds: extra.groupIds ?? [],
  layouts: {}, objectScopes: {}, comments: {}, flows: {}, checkpoints: [],
}) as unknown as DiagramDoc

/** A model query answering from a fixed "server" and recording its calls. It
 * answers EVERYTHING it knows, requested or not, as a careless server might. */
function serverOf(entities: Array<C4Object | Group>, connections: Connection[] = []) {
  const calls = { lookup: [] as string[][], connections: [] as string[][] }
  const query = {
    ...residentModelQuery,
    lookupMany: async (ids: string[]) => {
      calls.lookup.push(ids)
      return new Map(entities.map((e) => [e.id, e] as [string, C4Object | Group]))
    },
    connectionsMany: async (ids: string[]) => {
      calls.connections.push(ids)
      return new Map(connections.map((c) => [c.id, c]))
    },
  } as ModelQuery
  return { query, calls }
}

beforeEach(() => {
  h.doc = diagramDoc(['held', 'lagging'], { connectionIds: ['c1'], groupIds: ['g1'] })
  h.others = {}
  h.serverReadModel = false
  h.workspace = 'landscapeId=L&versionId=V'
  // The resident store has NOT loaded `lagging`, the group or the connection yet.
  useModelStore.setState({ objects: [obj('held')], connections: [], groups: [], domains: [], tags: [], decisionRecords: [] })
})
afterEach(() => {
  __setModelQueryForTest(null)
  __setServerFetchForTest(null)
})

describe('buildShareSnapshot — entities the resident store has not loaded yet', () => {
  it('takes every entity the shared diagram references from the model query', async () => {
    const server = serverOf([obj('held'), obj('lagging'), group('g1')], [conn('c1', 'held', 'lagging')])
    __setModelQueryForTest(server.query)
    const snap = await buildShareSnapshot({ rootDiagramId: 'paul', limitToDiagram: true })
    expect(snap.model.objects.map((o) => o.id).sort()).toEqual(['held', 'lagging'])
    expect(snap.model.groups.map((g) => g.id)).toEqual(['g1'])
    expect(snap.model.connections.map((c) => c.id)).toEqual(['c1'])
    // Only what was missing was asked for; the resident copy of `held` stays.
    expect(server.calls.lookup.flat().sort()).toEqual(['g1', 'lagging'])
    expect(snap.model.objects.find((o) => o.id === 'held')).toBe(useModelStore.getState().objects[0])
  })

  it('asks nothing when the store holds every referenced entity', async () => {
    useModelStore.setState({ objects: [obj('held'), obj('lagging')], groups: [group('g1')], connections: [conn('c1', 'held', 'lagging')] })
    const server = serverOf([])
    __setModelQueryForTest(server.query)
    const snap = await buildShareSnapshot({ rootDiagramId: 'paul', limitToDiagram: true })
    expect(snap.model.objects).toHaveLength(2)
    expect(server.calls.lookup).toEqual([])
    expect(server.calls.connections).toEqual([])
  })

  it('asks for the one list that is short, and only for it', async () => {
    useModelStore.setState({ objects: [obj('held'), obj('lagging')], groups: [group('g1')], connections: [] })
    const server = serverOf([], [conn('c1', 'held', 'lagging')])
    __setModelQueryForTest(server.query)
    const snap = await buildShareSnapshot({ rootDiagramId: 'paul', limitToDiagram: true })
    expect(snap.model.connections.map((c) => c.id)).toEqual(['c1'])
    expect(server.calls.lookup).toEqual([])
  })

  it('keeps an id nobody knows out (a dangling placement), and places nothing it did not ask for', async () => {
    const server = serverOf([obj('held'), obj('unrelated'), group('g-unrelated')], [conn('c-unrelated', 'held', 'held')])
    __setModelQueryForTest(server.query)
    const snap = await buildShareSnapshot({ rootDiagramId: 'paul', limitToDiagram: true })
    expect(snap.model.objects.map((o) => o.id)).toEqual(['held'])
    expect(snap.model.groups).toEqual([])
    expect(snap.model.connections).toEqual([])
  })

  it('refuses to build when the entity lookup fails, so no truncated link is persisted', async () => {
    const server = serverOf([])
    __setModelQueryForTest({ ...server.query, lookupMany: async () => { throw new Error('read model unavailable') } })
    await expect(buildShareSnapshot({ rootDiagramId: 'paul', limitToDiagram: true })).rejects.toThrow('read model unavailable')
  })

  it('refuses to build when the connection lookup fails', async () => {
    const server = serverOf([obj('lagging'), group('g1')])
    __setModelQueryForTest({ ...server.query, connectionsMany: async () => { throw new Error('connections unavailable') } })
    await expect(buildShareSnapshot({ rootDiagramId: 'paul', limitToDiagram: true })).rejects.toThrow('connections unavailable')
  })

  it('refuses to build when the workspace changes during the lookup', async () => {
    const server = serverOf([obj('lagging'), group('g1')], [conn('c1', 'held', 'lagging')])
    __setModelQueryForTest({
      ...server.query,
      lookupMany: async (ids: string[]) => { h.workspace = 'landscapeId=OTHER&versionId=V'; return server.query.lookupMany(ids) },
    })
    await expect(buildShareSnapshot({ rootDiagramId: 'paul', limitToDiagram: true })).rejects.toThrow(/workspace changed/)
  })

  it('completes entities only another diagram references, in a whole-landscape share, asking once per id', async () => {
    h.others = { second: diagramDoc(['far', 'lagging']), third: diagramDoc(['far']) }
    const server = serverOf([obj('lagging'), obj('far'), group('g1')], [conn('c1', 'held', 'lagging')])
    __setModelQueryForTest(server.query)
    const snap = await buildShareSnapshot({ rootDiagramId: 'paul', limitToDiagram: false })
    expect(snap.diagrams.map((d) => d.id).sort()).toEqual(['paul', 'second', 'third'])
    expect(snap.model.objects.map((o) => o.id).sort()).toEqual(['far', 'held', 'lagging'])
    expect(server.calls.lookup.flat().sort()).toEqual(['far', 'g1', 'lagging'])
  })
})

describe('buildShareSnapshot — server read model on', () => {
  // `getModelQuery()` answers `pagedModelQuery` here, which catches a server
  // error and falls back to the local floor: the lagging store. The share must
  // ask the server itself, so its failure stops the link.
  it('fails when the server lookup fails, instead of persisting the store\'s view', async () => {
    h.serverReadModel = true
    __setServerFetchForTest(async () => new Response('down', { status: 503 }))
    await expect(buildShareSnapshot({ rootDiagramId: 'paul', limitToDiagram: true })).rejects.toThrow()
  })

  it('takes the missing entities from the server routes', async () => {
    h.serverReadModel = true
    const urls: string[] = []
    __setServerFetchForTest(async (url) => {
      urls.push(String(url))
      if (String(url).includes('/api/model/lookup')) {
        return Response.json({ entities: [['lagging', obj('lagging')], ['g1', group('g1')]] })
      }
      return Response.json({ items: [{ connection: conn('c1', 'held', 'lagging') }] })
    })
    const snap = await buildShareSnapshot({ rootDiagramId: 'paul', limitToDiagram: true })
    expect(snap.model.objects.map((o) => o.id).sort()).toEqual(['held', 'lagging'])
    expect(snap.model.groups.map((g) => g.id)).toEqual(['g1'])
    expect(snap.model.connections.map((c) => c.id)).toEqual(['c1'])
    expect(urls.map((u) => new URL(u, 'http://x').pathname).sort())
      .toEqual(['/api/model/cache/connections/by-ids', '/api/model/lookup'])
  })
})

describe('completeReferencedEntities', () => {
  it('places an entity by the diagram list that named it, in batches of 100', async () => {
    const ids = Array.from({ length: 250 }, (_, i) => `o${i}`)
    const server = serverOf(ids.map(obj))
    const model = { objects: [], connections: [], groups: [], domains: [], tagSnapshots: [], decisionRecords: [] }
    const diagram = { id: 'd', name: 'd', type: 'context', objectIds: ids, connectionIds: [], groupIds: [], layouts: {}, objectScopes: {} }
    const out = await completeReferencedEntities([diagram as never], model as never, server.query)
    expect(out.objects).toHaveLength(250)
    expect(out.groups).toEqual([])
    expect(server.calls.lookup.map((batch) => batch.length)).toEqual([100, 100, 50])
  })
})
