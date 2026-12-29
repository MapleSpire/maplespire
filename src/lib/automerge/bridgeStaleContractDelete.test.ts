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
 * the REAL bridge in a CLASSIC tab whose workspace is promoted to the
 * summary contract while it is open. The base documents are fenced from then
 * on: the server forwards the tab's edits, never its deletes (it cannot tell a
 * wanted delete from a missing entity). The delete stayed in the tab's journal
 * until a reload: a tab never reloaded left the object to everyone else. Same
 * fixture shape as `bridgeResidentDelete.test.ts`.
 */

// @vitest-environment jsdom

/* eslint-disable @typescript-eslint/no-explicit-any */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { change as changeDoc, clone as cloneDoc, merge as mergeDocs } from '@automerge/automerge'
import { generateAutomergeUrl, type PeerId } from '@automerge/automerge-repo'
import * as repoModule from './repo'
import { repo } from './repo'
import * as durableSync from './durableSync'
import { pendingEntityIntents } from './entityIntents'
import type { ModelMeta, RegistryShard, RootDoc } from './types'
import { setActiveWorkspaceRef, workspaceRefKey, type WorkspaceRef } from './workspace'
import {
  __resetResolvedWorkspacesForTest,
  __resetWorkspaceBindingFramesForTest,
  holdWorkspaceOn,
  rememberResolvedWorkspace,
} from './workspaceBinding'
import { createMemoryKvStore, workspaceKvStore, __setWorkspaceKvBaseForTest } from '../modelQuery/kvStore'
import { useModelStore } from '../../stores/modelStore'
import { useAutomergeStatus } from '../../stores/automergeStatusStore'
import { loadRepointOverrides } from './repointOverrides'

vi.mock('../api/http', async (importOriginal) => ({
  ...await importOriginal<typeof import('../api/http')>(),
  apiFetch: vi.fn(async () => { throw new TypeError('Failed to fetch') }),
}))

const REF: WorkspaceRef = { landscapeId: 'default', versionId: 'current' }
const KEY = workspaceRefKey(REF)
const peer = 'server-peer' as PeerId
const shardsByUrl = new Map<string, unknown>()
const read = (handle: { doc(): unknown }) => handle.doc() as any
const copy = (from: unknown) => JSON.parse(JSON.stringify(from))
const settle = async () => { for (const ms of [300, 0, 0, 100, 0, 0]) await new Promise((resolve) => setTimeout(resolve, ms)) }
const intentOf = (kind: string, id: string) =>
  pendingEntityIntents.folded(KEY).find((intent) => intent.kind === kind && intent.id === id)

function versionGraph() {
  const objects = repo.create<Record<string, unknown>>({ objects: {} })
  const connections = repo.create<Record<string, unknown>>({ connections: {} })
  shardsByUrl.set(objects.url, objects)
  shardsByUrl.set(connections.url, connections)
  const meta = repo.create<ModelMeta>({
    objectShardUrls: [objects.url],
    connectionShardUrls: [connections.url],
    editsObjectShardUrl: objects.url,
    editsObjectShardUrls: [objects.url],
    editsConnectionShardUrl: connections.url,
    editsConnectionShardUrls: [connections.url],
    groups: {}, domains: {}, tagSnapshots: {}, decisionRecords: {},
    deletedObjectIds: [], deletedConnectionIds: [],
  } as unknown as ModelMeta)
  const shard = repo.create<RegistryShard>({ diagrams: {} } as RegistryShard)
  const root = repo.create<RootDoc>({ modelUrl: '', modelMetaUrl: meta.url, shardUrls: [shard.url] } as unknown as RootDoc)
  return { root, meta, shard, objects, connections }
}
type Graph = ReturnType<typeof versionGraph>

/** The server: what it serves, whether it answers, what it holds durably. */
interface Server {
  objects: Record<string, any>
  connections: Record<string, any>
  answers: boolean
  provable: boolean
  gate?: Promise<void>
  asked: number
  durable: (documentId: string) => boolean
  /** The deletions a fenced document's answer names (`fencedDurability.ts`). */
  leftAside?: (documentId: string) => string[] | undefined
  /** The same for the names of diagrams. */
  namesAside?: (documentId: string) => string[] | undefined
}

/** How many of the two base documents the tab still counts as not saved. */
const baseDocumentsOwed = (graph: Graph, owed: readonly string[]) => owed
  .filter((id) => id === graph.objects.documentId || id === graph.connections.documentId).length

/** Paul's classic tab: X, Y and Y→X, all known to the server. */
async function paulsTab(): Promise<{ graph: Graph; server: Server; x: string; y: string; link: string; promote: () => void }> {
  const graph = versionGraph()
  vi.spyOn(repoModule, 'getRootHandle').mockImplementation(async () => {
    rememberResolvedWorkspace(REF, { landscapeId: 'default', versionId: 'V1' }, { from: 'root-fetch', rootUrl: graph.root.url })
    return graph.root as any
  })
  vi.spyOn(repoModule, 'findModelMetaHandle').mockResolvedValue(graph.meta as any)
  vi.spyOn(repoModule, 'getRegistryShardHandles').mockResolvedValue([graph.shard] as any)
  const { startBridge, isBootFromServerActive } = await import('./bridge')
  await startBridge(REF)
  expect(isBootFromServerActive(), 'void-run guard: a classic session').toBe(false)
  const add = (name: string) => useModelStore.getState().addObject({
    type: 'system', name, position: { x: 0, y: 0 }, size: { width: 200, height: 100 },
  } as any)
  const [x, y] = ['X', 'Y'].map(add)
  const link = useModelStore.getState().addConnection({ fromId: y, toId: x, label: 'uses' } as any)
  await vi.waitFor(() => expect(read(graph.connections).connections[link]).toBeTruthy(), { timeout: 5_000 })
  const server: Server = {
    objects: copy(read(graph.objects).objects), connections: copy(read(graph.connections).connections),
    answers: true, provable: true, asked: 0, durable: () => false,
  }
  const { __setServerFetchForTest } = await import('../modelQuery/server')
  __setServerFetchForTest(async (url, init) => {
    if (new URL(String(url), 'http://x').pathname !== '/api/model/durability-witness') throw new TypeError('Failed to fetch')
    server.asked += 1
    await server.gate
    if (!server.answers) throw new TypeError('Failed to fetch')
    const body = JSON.parse(String(init?.body)) as { objects?: string[]; connections?: string[] }
    const held = (from: Record<string, any>, ids: string[] = []) => Object.fromEntries(ids.filter((id) => from[id]).map((id) => [id, copy(from[id])]))
    return new Response(JSON.stringify({
      landscapeId: 'default', versionId: 'V1', absenceProvable: server.provable,
      objects: held(server.objects, body.objects), connections: held(server.connections, body.connections), batches: {}, incident: {},
    }))
  })
  vi.spyOn(repo, 'peers', 'get').mockReturnValue([peer])
  // A promoted server stores apart what it is sent for a base document.
  const apart = (documentId: string) => read(graph.root).registrySummaryOnly === true && !server.leftAside
    && [graph.objects, graph.connections].some((handle) => handle.documentId === documentId)
  vi.spyOn(durableSync, 'acknowledgeDurableDocumentHeads').mockImplementation(async (requests: any) =>
    requests.map((request: any) => ({
      documentId: request.documentId, durable: server.durable(request.documentId), deletionsLeftAside: server.leftAside?.(request.documentId),
      storedApart: apart(request.documentId) && !server.durable(request.documentId) ? true : undefined,
      diagramsLeftAside: server.namesAside?.(request.documentId),
    })) as any)
  return {
    graph, server, x, y, link,
    promote: () => {
      graph.root.change((doc: any) => { doc.registrySummaryOnly = true })
      expect(useAutomergeStatus.getState().workspaceContractStale, 'void-run guard: the tab knows').toBe(true)
    },
  }
}

const listed = (graph: Graph) => ({ objects: [...read(graph.meta).deletedObjectIds], connections: [...read(graph.meta).deletedConnectionIds] })
const inStore = (id: string) => useModelStore.getState().objects.some((object) => object.id === id)

function cleanTab(): void {
  beforeEach(async () => {
    const { __resetBootCachedRootFallbackForTest } = await import('./bridge')
    __resetBootCachedRootFallbackForTest()
    localStorage.clear()
    localStorage.setItem('maplespire:bootFromServer', 'false')
    __setWorkspaceKvBaseForTest(createMemoryKvStore())
    setActiveWorkspaceRef(REF)
    useModelStore.setState({
      objects: [], connections: [], groups: [], domains: [], tags: [],
      diagrams: [], comments: [], flows: [], decisionRecords: [],
      currentDiagramId: null, selectedItems: [], workspaceReadOnly: false,
      pendingDeletedObjectIds: [], pendingDeletedConnectionIds: [],
      pendingDeletedGroupIds: [], pendingDeletedDiagramIds: [], deletedDiagramIds: [],
    })
    useAutomergeStatus.setState({
      status: 'connecting', ready: false, visualReady: false, editReady: false,
      projectedWorkspace: null, error: null, bootFallbackActive: false, workspaceRepointNotice: null,
    })
    for (const level of ['error', 'warn', 'info'] as const) vi.spyOn(console, level).mockImplementation(() => undefined)
    vi.spyOn(repoModule, 'routeWorkspaceNetwork').mockResolvedValue(undefined)
    vi.spyOn(repoModule, 'cachedRootUrlFor').mockReturnValue(null)
    vi.spyOn(repoModule, 'lastAttemptedRootUrlFor').mockReturnValue(null)
    vi.spyOn(repoModule, 'getModelShardHandles').mockImplementation(async (urls: readonly string[]) =>
      urls.map((url) => shardsByUrl.get(url)) as any)
  })

  afterEach(async () => {
    const { stopBridge } = await import('./bridge')
    const { __setServerFetchForTest } = await import('../modelQuery/server')
    __setServerFetchForTest(null)
    stopBridge()
    repoModule.activeDocumentShare.beginSession('deletion: next test')
    repoModule.activeDocumentShare.endSession()
    holdWorkspaceOn(null)
    __resetWorkspaceBindingFramesForTest()
    __resetResolvedWorkspacesForTest()
    __setWorkspaceKvBaseForTest(null)
    shardsByUrl.clear()
    localStorage.clear()
    pendingEntityIntents.__forgetInMemoryForTest(KEY)
    vi.restoreAllMocks()
  })
}

describe('a delete made in a classic tab reaches the others once the workspace is promoted', () => {
  cleanTab()

  it.each(['before', 'after'])('made %s the tab hears of the promotion: listed in ModelMeta with its connection, no reload', async (when) => {
    const { graph, x, y, link, promote } = await paulsTab()
    if (when === 'after') promote()
    useModelStore.getState().deleteObject(x)
    await settle()
    if (when === 'before') {
      expect(listed(graph), 'not listed in an ordinary workspace').toEqual({ objects: [], connections: [] })
      promote()
    }
    await vi.waitFor(() => expect(listed(graph)).toEqual({ objects: [x], connections: [link] }), { timeout: 5_000 })
    expect(read(graph.meta).deletedObjectIds, 'void-run guard: Y is kept').not.toContain(y)
  }, 30_000)

  it('stays owed until the server holds ModelMeta: the base documents alone release nothing', async () => {
    const { graph, server, x, link, promote } = await paulsTab()
    useModelStore.getState().deleteObject(x)
    await settle()
    promote()
    await vi.waitFor(() => expect(intentOf('object', x)?.sent?.carriers.map((carrier) => carrier.documentId)).toEqual([graph.meta.documentId]), { timeout: 5_000 })
    server.durable = (documentId) => documentId !== graph.meta.documentId
    await new Promise((resolve) => setTimeout(resolve, 2_000))
    expect(intentOf('object', x)?.op, 'ModelMeta refused or not received').toBe('delete')
    server.durable = () => true
    await vi.waitFor(() => { expect(intentOf('object', x)).toBeUndefined(); expect(intentOf('connection', link)).toBeUndefined() }, { timeout: 10_000 })
  }, 30_000)

  it('Marie changed the object since: it stays, and Paul is asked', async () => {
    const { graph, server, x, promote } = await paulsTab()
    useModelStore.getState().deleteObject(x)
    await settle()
    server.objects[x].description = 'written by Marie'
    promote()
    await vi.waitFor(async () => {
      const rows = await loadRepointOverrides(workspaceKvStore())
      expect(rows.map((row) => row.entityId)).toContain(x)
    }, { timeout: 8_000 })
    expect(listed(graph).objects).toEqual([])
  }, 30_000)

  it('the question for Paul could not be recorded: the delete stays owed until it is', async () => {
    const { server, x, promote } = await paulsTab()
    useModelStore.getState().deleteObject(x)
    await settle()
    server.objects[x].description = 'written by Marie'
    const record = vi.spyOn(await import('./repointOverrides'), 'recordRepointOverrides').mockRejectedValueOnce(new Error('injected'))
    promote()
    await vi.waitFor(() => expect(record).toHaveBeenCalled(), { timeout: 8_000 })
    await vi.waitFor(async () => expect((await loadRepointOverrides(workspaceKvStore())).map((row) => row.entityId)).toContain(x), { timeout: 20_000 })
  }, 40_000)

  it.each([
    ['the server does not answer', { answers: false }],
    ['the server proves nothing and shows nothing', { provable: false, objects: {}, connections: {} }],
  ])('%s: nothing is written, the delete stays owed, then goes when it answers', async (_what, silence) => {
    const { graph, server, x, link, promote } = await paulsTab()
    const real = { ...server }
    Object.assign(server, silence)
    useModelStore.getState().deleteObject(x)
    await settle()
    promote()
    await vi.waitFor(() => expect(server.asked).toBeGreaterThan(real.asked), { timeout: 5_000 })
    await settle()
    expect(listed(graph)).toEqual({ objects: [], connections: [] })
    expect(intentOf('object', x)?.op).toBe('delete')
    Object.assign(server, { answers: true, provable: true, objects: real.objects, connections: real.connections })
    await vi.waitFor(() => expect(listed(graph)).toEqual({ objects: [x], connections: [link] }), { timeout: 20_000 })
  }, 40_000)

  it('undone after it was written: back for everyone with its connection; redone: deleted again', async () => {
    const { graph, x, link, promote } = await paulsTab()
    promote()
    const { objects, connections } = useModelStore.getState()
    useModelStore.getState().deleteObject(x)
    await vi.waitFor(() => expect(listed(graph)).toEqual({ objects: [x], connections: [link] }), { timeout: 5_000 })
    useModelStore.setState({ objects, connections })
    await vi.waitFor(() => expect(listed(graph)).toEqual({ objects: [], connections: [] }), { timeout: 5_000 })
    await settle()
    expect(inStore(x), 'still on Paul’s screen').toBe(true)
    expect(intentOf('object', x), 'a reload has nothing to delete').toBeUndefined()
    useModelStore.getState().deleteObject(x)
    await vi.waitFor(() => expect(listed(graph)).toEqual({ objects: [x], connections: [link] }), { timeout: 5_000 })
  }, 30_000)

  it('redone while the server still serves the first delete: deleted, not taken for done', async () => {
    const { graph, server, x, link, promote } = await paulsTab()
    promote()
    const { objects, connections } = useModelStore.getState()
    useModelStore.getState().deleteObject(x)
    await vi.waitFor(() => expect(listed(graph).objects).toEqual([x]), { timeout: 5_000 })
    server.objects = { }
    server.connections = { }
    useModelStore.setState({ objects, connections })
    await vi.waitFor(() => expect(listed(graph).objects).toEqual([]), { timeout: 5_000 })
    useModelStore.getState().deleteObject(x)
    await vi.waitFor(() => expect(listed(graph)).toEqual({ objects: [x], connections: [link] }), { timeout: 5_000 })
  }, 30_000)

  it('deleted offline, undone, deleted again, the server not having seen the undo: listed again', async () => {
    const { graph, server, x, link, promote } = await paulsTab()
    const { objects, connections } = useModelStore.getState()
    useModelStore.getState().deleteObject(x)
    await vi.waitFor(() => expect(read(graph.objects).objects[x]).toBeUndefined(), { timeout: 5_000 })
    promote()
    await vi.waitFor(() => expect(listed(graph).objects).toEqual([x]), { timeout: 5_000 })
    server.objects = {}
    server.connections = {}
    useModelStore.setState({ objects, connections })
    await vi.waitFor(() => expect(listed(graph).objects).toEqual([]), { timeout: 5_000 })
    useModelStore.getState().deleteObject(x)
    await vi.waitFor(() => expect(listed(graph)).toEqual({ objects: [x], connections: [link] }), { timeout: 5_000 })
  }, 30_000)

  it('undone while the server is being asked: never written', async () => {
    const { graph, server, x, promote } = await paulsTab()
    promote()
    let open = () => undefined as void
    server.gate = new Promise((resolve) => { open = resolve })
    const { objects, connections } = useModelStore.getState()
    const before = server.asked
    useModelStore.getState().deleteObject(x)
    await vi.waitFor(() => expect(server.asked).toBeGreaterThan(before), { timeout: 5_000 })
    useModelStore.setState({ objects, connections })
    open()
    await settle()
    expect(listed(graph)).toEqual({ objects: [], connections: [] })
    expect(inStore(x)).toBe(true)
  }, 30_000)

  it('undone once a compaction emptied the list: the object is owed again', async () => {
    const { graph, x, promote } = await paulsTab()
    promote()
    const { objects, connections } = useModelStore.getState()
    useModelStore.getState().deleteObject(x)
    await vi.waitFor(() => expect(listed(graph).objects).toEqual([x]), { timeout: 5_000 })
    graph.meta.change((doc: any) => { doc.deletedObjectIds.splice(0); doc.deletedConnectionIds.splice(0) })
    await settle()
    useModelStore.setState({ objects, connections })
    await vi.waitFor(() => expect(intentOf('object', x)?.op).toBe('upsert'), { timeout: 5_000 })
  }, 30_000)

  it('undone once the server confirmed everything: back for everyone', async () => {
    const { graph, server, x, y, link, promote } = await paulsTab()
    promote()
    server.durable = () => true
    const { objects, connections } = useModelStore.getState()
    useModelStore.getState().deleteObject(x)
    await vi.waitFor(() => { expect(listed(graph)).toEqual({ objects: [x], connections: [link] }); expect(intentOf('object', x)).toBeUndefined() }, { timeout: 10_000 })
    useModelStore.getState().updateObject(y, { name: 'an unrelated edit' })
    await settle()
    useModelStore.setState({ objects, connections })
    await vi.waitFor(() => expect(listed(graph)).toEqual({ objects: [], connections: [] }), { timeout: 5_000 })
  }, 30_000)

  it('another delete made while the server is being asked waits for its own answer: Marie had changed the object', async () => {
    const { graph, server, x, y, promote } = await paulsTab()
    promote()
    server.objects[y] = { ...server.objects[y], description: 'written by Marie' }
    let open = () => undefined as void
    server.gate = new Promise((resolve) => { open = resolve })
    const before = server.asked
    useModelStore.getState().deleteObject(x)
    await vi.waitFor(() => expect(server.asked).toBeGreaterThan(before), { timeout: 5_000 })
    useModelStore.getState().deleteObject(y)
    open()
    await vi.waitFor(() => expect(listed(graph).objects).toContain(x), { timeout: 5_000 })
    await new Promise((resolve) => setTimeout(resolve, 3_000))
    expect(listed(graph).objects).toEqual([x])
  }, 30_000)

  it('another delete made while the server is being asked is not taken for done', async () => {
    const { graph, server, x, y, promote } = await paulsTab()
    promote()
    let open = () => undefined as void
    server.gate = new Promise((resolve) => { open = resolve })
    const before = server.asked
    useModelStore.getState().deleteObject(x)
    await vi.waitFor(() => expect(server.asked).toBeGreaterThan(before), { timeout: 5_000 })
    useModelStore.getState().deleteObject(y)
    open()
    await vi.waitFor(() => expect(listed(graph).objects).toEqual([x, y]), { timeout: 5_000 })
  }, 30_000)

  it('ModelMeta not loaded at the delete, or its write failing: still owed, then written by itself', async () => {
    const { graph, x, y, promote } = await paulsTab()
    promote()
    const doc = graph.meta.doc.bind(graph.meta)
    let loaded = false
    vi.spyOn(graph.meta, 'doc').mockImplementation((() => (loaded ? doc() : undefined)) as any)
    useModelStore.getState().deleteObject(x)
    await settle()
    expect(intentOf('object', x)?.op, 'owed').toBe('delete')
    loaded = true
    await vi.waitFor(() => expect(listed(graph).objects).toEqual([x]), { timeout: 13_000 })
    const change = graph.meta.change.bind(graph.meta)
    let failures = 0
    vi.spyOn(graph.meta, 'change').mockImplementation(((...args: Parameters<typeof change>) => {
      if (failures === 0) { failures += 1; throw new Error('injected') }
      return change(...args)
    }) as any)
    useModelStore.getState().deleteObject(y)
    await settle()
    expect(failures, 'void-run guard').toBe(1)
    expect(listed(graph).objects).toEqual([x])
    expect(intentOf('object', y)?.op, 'owed').toBe('delete')
    await vi.waitFor(() => expect(listed(graph).objects).toEqual([x, y]), { timeout: 25_000 })
  }, 60_000)

  it.each([true, false])('a tag, group or domain changed here while Marie changes others (promoted: %s): both stay, and what she deleted stays deleted', async (promoted) => {
    const { graph, promote } = await paulsTab()
    const group = (id: string, name: string) => ({ id, name, objectIds: [], position: { x: 0, y: 0 }, size: { width: 9, height: 9 } })
    useModelStore.setState({
      tags: [{ tagId: 't1', name: 'T1' }, { tagId: 't2', name: 'T2' }, { tagId: 't3', name: 'T3' }],
      groups: [group('g1', 'G1')], domains: [{ id: 'd1', name: 'D1' }],
    } as any)
    await vi.waitFor(() => expect(read(graph.meta).domains.d1).toBeTruthy(), { timeout: 5_000 })
    if (promoted) promote()
    await settle()
    useModelStore.setState({
      tags: [{ tagId: 't1', name: 'Paul' }, { tagId: 't2', name: 'Paul too' }, { tagId: 't4', name: 'New, Paul' }],
      groups: [group('g1', 'Paul')], domains: [{ id: 'd1', name: 'Paul' }],
    } as any)
    graph.meta.change((doc: any) => {
      delete doc.tagSnapshots.t2
      doc.tagSnapshots.t5 = { tagId: 't5', name: 'Marie' }
      doc.groups.g1.objectIds.push('hers')
      doc.domains.d2 = { id: 'd2', name: 'Marie' }
    })
    await settle()
    await settle()
    const { tagSnapshots, groups, domains } = copy(read(graph.meta))
    const names = (rows: Record<string, { name: string }>) => Object.fromEntries(Object.entries(rows).map(([id, { name }]) => [id, name]))
    expect(names(tagSnapshots)).toEqual({ t1: 'Paul', t4: 'New, Paul', t5: 'Marie' })
    expect(groups.g1).toMatchObject({ name: 'Paul', objectIds: ['hers'] })
    expect(names(domains)).toEqual({ d1: 'Paul', d2: 'Marie' })
    // Written: a later change of hers to the same tag is no longer covered.
    graph.meta.change((doc: any) => { doc.tagSnapshots.t1.name = 'Marie, later' })
    await settle()
    expect((useModelStore.getState().tags.find(({ tagId }) => tagId === 't1') as any)?.name).toBe('Marie, later')
  }, 30_000)

  it.each([true, false])('Marie changes a group twice while Paul types in it (promoted: %s): her last value and both memberships stay', async (promoted) => {
    const { graph, promote } = await paulsTab()
    const row = { id: 'g1', name: 'G', color: 'red', objectIds: ['a', 'b'], position: { x: 0, y: 0 }, size: { width: 9, height: 9 } }
    useModelStore.setState({ groups: [row] } as any)
    await vi.waitFor(() => expect(read(graph.meta).groups.g1).toBeTruthy(), { timeout: 5_000 })
    if (promoted) promote()
    await settle()
    const type = (name: string, patch: object = {}) => useModelStore.setState(({ groups }: any) => ({ groups: groups.map((group: any) => ({ ...group, name, ...patch })) }))
    type('Pa', { objectIds: ['a', 'b', 'his'], technologyUsages: { his: { id: 'his' } } })
    graph.meta.change((doc: any) => { doc.groups.g1.color = 'blue'; doc.groups.g1.technologyUsages = { hers: { id: 'hers' } }; doc.groups.g1.objectIds.push('hers', 'hers too') })
    await vi.waitFor(() => expect((useModelStore.getState().groups[0] as any).color).toBe('blue'), { timeout: 100, interval: 1 })
    type('Paul')
    graph.meta.change((doc: any) => { doc.groups.g1.color = 'green'; doc.groups.g1.objectIds.splice(doc.groups.g1.objectIds.indexOf('hers'), 1) })
    expect(String(read(graph.meta).groups.g1.name), 'void-run guard: nothing written yet').toBe('G')
    await settle()
    await settle()
    const { name, color, objectIds, technologyUsages } = copy(read(graph.meta)).groups.g1
    expect(Object.keys(technologyUsages).sort(), 'the first of each').toEqual(['hers', 'his'])
    expect({ name, color, objectIds: [...objectIds].sort() }).toEqual({ name: 'Paul', color: 'green', objectIds: ['a', 'b', 'hers too', 'his'] })
  }, 30_000)

  it.each([true, false])('two people give a decision its first status change at once (promoted: %s): both are in its history', async (promoted) => {
    const { graph, promote } = await paulsTab()
    const decision = { id: 'd1', number: 1, title: 'D', summary: '', status: 'in-progress', author: '', createdAt: '2026-01-01', updatedAt: '2026-01-01', content: '', related: [] }
    useModelStore.setState({ decisionRecords: [decision] } as any)
    await vi.waitFor(() => expect(read(graph.meta).decisionRecords.d1).toBeTruthy(), { timeout: 5_000 })
    if (promoted) promote()
    await settle()
    const began = { status: 'in-progress', date: '2026-01-01' }
    useModelStore.setState({ decisionRecords: [{ ...decision, status: 'approved', history: [began, { status: 'approved', date: 'his' }] }] } as any)
    graph.meta.change((doc: any) => { doc.decisionRecords.d1.history = [began, { status: 'rejected', date: 'hers' }] })
    await settle()
    await settle()
    expect(copy(read(graph.meta)).decisionRecords.d1.history.map(({ date }: any) => date)).toEqual(['2026-01-01', 'hers', 'his'])
  }, 30_000)

  it.each(['by itself', 'as the page closes'])('the write of a group fails: never Synced, then written %s', async (how) => {
    const { graph, server, promote } = await paulsTab()
    const { __pendingDurabilityCountForTest: owed } = await import('./bridge')
    server.durable = () => true
    promote()
    await vi.waitFor(() => expect(owed()).toBe(0), { timeout: 10_000 })
    const change = graph.meta.change.bind(graph.meta)
    let failing = true
    let failures = 0
    vi.spyOn(graph.meta, 'change').mockImplementation(((...args: Parameters<typeof change>) => {
      if (failing) { failures += 1; throw new Error('injected') }
      return change(...args)
    }) as any)
    // The throw leaves the write's timer: seen here, not by the runner.
    const theirs = process.listeners('uncaughtException')
    const thrown: unknown[] = []
    const see = (error: unknown) => { thrown.push(error) }
    process.removeAllListeners('uncaughtException').on('uncaughtException', see)
    useModelStore.setState({ domains: [{ id: 'd1', name: 'Paul' }] } as any)
    await vi.waitFor(() => expect(failures).toBeGreaterThan(0), { timeout: 5_000 })
    await settle()
    expect(owed()).toBeGreaterThan(0)
    // Right after a failure, no write is scheduled: a page that closes makes one.
    const seen = failures
    await vi.waitFor(() => expect(failures).toBeGreaterThan(seen), { timeout: 5_000, interval: 1 })
    failing = false
    if (how === 'as the page closes') {
      window.dispatchEvent(new Event('pagehide'))
      expect(String(read(graph.meta).domains?.d1?.name)).toBe('Paul')
    }
    await vi.waitFor(() => expect(String(read(graph.meta).domains?.d1?.name)).toBe('Paul'), { timeout: 10_000 })
    process.off('uncaughtException', see)
    for (const listener of theirs) process.on('uncaughtException', listener)
    expect(thrown.map(String)).toEqual(thrown.map(() => 'Error: injected'))
    await vi.waitFor(() => expect(owed()).toBe(0), { timeout: 10_000 })
  }, 40_000)

  it('a delete of an earlier session goes too, and an undo leaves nothing to replay; one still on screen waits', async () => {
    const { graph, x, y, promote } = await paulsTab()
    const { objects } = useModelStore.getState()
    for (const id of [x, y]) pendingEntityIntents.recordDelete(KEY, 'object', id, { seen: objects.find((object) => object.id === id) })
    useModelStore.setState({ objects: objects.filter((object) => object.id !== x) })
    promote()
    await vi.waitFor(() => expect(listed(graph).objects).toEqual([x]), { timeout: 5_000 })
    expect(intentOf('object', y)?.op, 'on screen: the reload settles it').toBe('delete')
    useModelStore.setState({ objects })
    await vi.waitFor(() => expect(listed(graph).objects).toEqual([]), { timeout: 5_000 })
    expect(intentOf('object', x)).toBeUndefined()
  }, 30_000)

  it('a delete carried from another version, where the object had another value: neither written nor asked about here', async () => {
    const { graph, server, x, promote } = await paulsTab()
    const ledgers = pendingEntityIntents.ledgers(KEY)
    const here = ledgers.here
    ledgers.here = 'default/V0'
    pendingEntityIntents.recordDelete(KEY, 'object', x, { seen: { ...useModelStore.getState().objects.find(({ id }) => id === x)!, name: 'as in V0' } })
    ledgers.here = here
    expect(intentOf('object', x)?.carried, 'void-run guard').toBe(true)
    const extra = useModelStore.getState().addObject({ type: 'system', name: 'Z', position: { x: 0, y: 0 }, size: { width: 200, height: 100 } } as any)
    await settle()
    server.objects[extra] = copy(read(graph.objects).objects[extra])
    useModelStore.setState({ objects: useModelStore.getState().objects.filter(({ id }) => id !== x) })
    promote()
    useModelStore.getState().deleteObject(extra)
    await vi.waitFor(() => expect(listed(graph).objects).toContain(extra), { timeout: 5_000 })
    await settle()
    expect(listed(graph).objects).toEqual([extra])
    expect(intentOf('object', x)?.op).toBe('delete')
  }, 30_000)

  it('the deletes written before the bridge stopped are not those of the version opened next in this page', async () => {
    const first = await paulsTab()
    const { x } = first
    first.promote()
    useModelStore.getState().deleteObject(x)
    await vi.waitFor(() => expect(listed(first.graph).objects).toEqual([x]), { timeout: 5_000 })
    first.server.durable = () => true
    await vi.waitFor(() => expect(intentOf('object', x)).toBeUndefined(), { timeout: 10_000 })
    const { stopBridge } = await import('./bridge')
    const xs = copy(first.server.objects[x])
    stopBridge()
    useModelStore.setState({ objects: [], connections: [], diagrams: [], pendingDeletedObjectIds: [], pendingDeletedConnectionIds: [] })
    // The next version: promoted under the tab too, and Marie deleted its X.
    const next = await paulsTab()
    next.graph.meta.change((doc) => { doc.deletedObjectIds = [x] })
    next.promote()
    await settle()
    useModelStore.setState((state) => ({ objects: [...state.objects, xs] }))
    await settle()
    expect(listed(next.graph).objects, 'not the undo of the other version').toEqual([x])
  }, 60_000)

  it('deletes carried from another version, and an edit, are left to the reload', async () => {
    const { graph, server, x, y, link, promote } = await paulsTab()
    const { objects, connections } = useModelStore.getState()
    const [paulsX, paulsY] = [x, y].map((id) => objects.find((object) => object.id === id)!)
    const ledgers = pendingEntityIntents.ledgers(KEY)
    const here = ledgers.here
    ledgers.here = 'default/V0'
    pendingEntityIntents.recordDelete(KEY, 'object', x, { seen: paulsX })
    pendingEntityIntents.recordDelete(KEY, 'connection', link, { seen: connections.find((connection) => connection.id === link) })
    ledgers.here = here
    expect(intentOf('object', x)?.carried, 'void-run guard').toBe(true)
    pendingEntityIntents.recordUpsert(KEY, 'object', y, { ...paulsY, name: 'typed' }, paulsY)
    const extra = useModelStore.getState().addObject({ type: 'system', name: 'Z', position: { x: 0, y: 0 }, size: { width: 200, height: 100 } } as any)
    await settle()
    server.objects[extra] = copy(read(graph.objects).objects[extra])
    useModelStore.setState({
      objects: useModelStore.getState().objects.filter((object) => object.id !== x),
      connections: useModelStore.getState().connections.filter((connection) => connection.id !== link),
    })
    promote()
    useModelStore.getState().deleteObject(extra)
    await vi.waitFor(() => expect(listed(graph).objects).toContain(extra), { timeout: 5_000 })
    await settle()
    expect(listed(graph)).toEqual({ objects: [extra], connections: [] })
    expect(intentOf('connection', link)?.op).toBe('delete')
    expect(intentOf('object', x)?.op).toBe('delete')
    expect(intentOf('object', y)).toMatchObject({ op: 'upsert', snapshot: { name: 'typed' } })
    expect(intentOf('object', y)?.sent, 'the edit is not said to be written').toBeUndefined()
  }, 30_000)

  it.each(['the mark of the base write lands late', 'an edit follows at once'])('%s: only ModelMeta carries the delete', async (what) => {
    const { graph, x, y, promote } = await paulsTab()
    const flush = repo.flush.bind(repo)
    vi.spyOn(repo, 'flush').mockImplementation(async (ids) => { await new Promise((resolve) => setTimeout(resolve, 600)); return flush(ids) })
    useModelStore.getState().deleteObject(x)
    await vi.waitFor(() => expect(read(graph.objects).objects[x]).toBeUndefined(), { timeout: 5_000 })
    if (what.startsWith('an edit')) await new Promise((resolve) => setTimeout(resolve, 900))
    promote()
    await vi.waitFor(() => expect(listed(graph).objects).toEqual([x]), { timeout: 5_000, interval: 5 })
    useModelStore.getState().updateObject(y, { name: 'an edit' })
    await new Promise((resolve) => setTimeout(resolve, 2_000))
    expect(intentOf('object', x)?.sent?.carriers.map((carrier) => carrier.documentId)).toEqual([graph.meta.documentId])
  }, 30_000)

  it('the badge: a delete the server left aside is still owed; undone, nothing is', async () => {
    const { graph, server, x, link, promote } = await paulsTab()
    const { __pendingDurabilityCountForTest: owed, __bridgeDurableHeadDocumentIdsForTest: documents } = await import('./bridge')
    server.durable = () => true
    await vi.waitFor(() => expect(owed(), 'the server has them').toBe(0), { timeout: 10_000 })
    const left: Record<string, string[]> = { [graph.objects.documentId]: [x], [graph.connections.documentId]: [link] }
    server.durable = (documentId) => !left[documentId]
    server.leftAside = (documentId) => left[documentId]
    const { objects, connections } = useModelStore.getState()
    server.provable = false
    useModelStore.getState().deleteObject(x)
    await vi.waitFor(() => expect(read(graph.objects).objects[x]).toBeUndefined(), { timeout: 5_000 })
    promote()
    await new Promise((resolve) => setTimeout(resolve, 2_500))
    expect(baseDocumentsOwed(graph, documents()), 'both base documents are still owed').toBe(2)
    expect(owed()).toBeGreaterThan(0)
    useModelStore.setState({ objects, connections })
    await vi.waitFor(() => expect(owed()).toBe(0), { timeout: 8_000 })
    expect(listed(graph)).toEqual({ objects: [], connections: [] })
  }, 30_000)

  it('the badge: a delete made after the announcement is saved once ModelMeta is; undone, nothing is owed', async () => {
    const { server, x, promote } = await paulsTab()
    const { __pendingDurabilityCountForTest: owed } = await import('./bridge')
    server.durable = () => true
    promote()
    const { objects, connections } = useModelStore.getState()
    useModelStore.getState().deleteObject(x)
    expect(owed(), 'not written yet').toBeGreaterThan(0)
    await vi.waitFor(() => expect(owed()).toBe(0), { timeout: 8_000 })
    useModelStore.setState({ objects, connections })
    await vi.waitFor(() => expect(owed()).toBe(0), { timeout: 8_000 })
    expect(intentOf('object', x)).toBeUndefined()
  }, 30_000)

  it('Marie\'s late edit brings the deleted object back in this tab: an edit of something else leaves it deleted', async () => {
    const { graph, x, y, promote } = await paulsTab()
    const value = copy(read(graph.objects).objects[x])
    useModelStore.getState().deleteObject(x)
    await settle()
    promote()
    await vi.waitFor(() => expect(listed(graph).objects).toEqual([x]), { timeout: 5_000 })
    graph.objects.change((doc: any) => { doc.objects[x] = { ...value, description: 'written by Marie' } })
    await vi.waitFor(() => expect(inStore(x), 'void-run guard').toBe(true), { timeout: 5_000 })
    useModelStore.getState().updateObject(y, { name: 'renamed' })
    await settle()
    expect(listed(graph).objects).toEqual([x])
  }, 30_000)

  it('an object merely missing from this tab is never listed', async () => {
    const { graph, server, x, promote } = await paulsTab()
    const before = server.asked
    useModelStore.setState({ objects: useModelStore.getState().objects.filter((object) => object.id !== x) })
    promote()
    await settle()
    await settle()
    expect(inStore(x), 'void-run guard').toBe(false)
    expect(listed(graph)).toEqual({ objects: [], connections: [] })
    expect(server.asked).toBe(before)
  }, 30_000)

  it('edited after the announcement, then deleted: Marie changed nothing, so it is deleted', async () => {
    const { graph, x, promote } = await paulsTab()
    promote()
    useModelStore.getState().updateObject(x, { name: 'typed by Paul' })
    useModelStore.getState().deleteObject(x)
    await vi.waitFor(() => expect(listed(graph).objects).toEqual([x]), { timeout: 5_000 })
  }, 30_000)

  it('a second pass writes nothing more', async () => {
    const { graph, x, y, link, promote } = await paulsTab()
    promote()
    useModelStore.getState().deleteObject(x)
    await vi.waitFor(() => expect(listed(graph).objects).toEqual([x]), { timeout: 5_000 })
    useModelStore.getState().deleteObject(y)
    await vi.waitFor(() => expect(listed(graph).objects).toEqual([x, y]), { timeout: 5_000 })
    expect(listed(graph).connections).toEqual([link])
  }, 30_000)
})

describe('what a classic tab changes once the workspace is promoted is written, or journaled for the reload', () => {
  cleanTab()
  const owedNow = async () => (await import('./bridge')).__pendingDurabilityCountForTest()
  /** A closed diagram, in the registry and with its document, nothing owed. */
  async function withClosedDiagram() {
    const tab = await paulsTab()
    tab.server.durable = () => true
    const id = useModelStore.getState().addDiagram({ name: 'Old name', type: 'context', objectIds: [], connectionIds: [], groupIds: [], layouts: {} } as any)
    await vi.waitFor(() => expect(read(tab.graph.shard).diagrams[id]?.docUrl).toBeTruthy(), { timeout: 8_000 })
    if (useModelStore.getState().currentDiagramId === id) useModelStore.setState({ currentDiagramId: null })
    await vi.waitFor(async () => expect(await owedNow()).toBe(0), { timeout: 10_000 })
    const handle = await repo.find(read(tab.graph.shard).diagrams[id].docUrl)
    return { ...tab, id, handle: handle as { doc(): unknown } }
  }

  it('group, domain, tag and decision: created, changed and deleted in ModelMeta, no reload', async () => {
    const { graph, promote } = await paulsTab()
    const group = (id: string, name: string) => ({ id, name, objectIds: [], position: { x: 0, y: 0 }, size: { width: 10, height: 10 } })
    const decision = (id: string, title: string) => ({ id, title, status: 'proposed', links: [] })
    useModelStore.setState({
      groups: [group('g1', 'G1'), group('g2', 'G2')], domains: [{ id: 'd1', name: 'D1' }, { id: 'd2', name: 'D2' }],
      tags: [{ tagId: 't1', name: 'T1' }, { tagId: 't2', name: 'T2' }], decisionRecords: [decision('r1', 'R1'), decision('r2', 'R2')],
    } as any)
    await vi.waitFor(() => expect(Object.keys(read(graph.meta).decisionRecords)).toEqual(['r1', 'r2']), { timeout: 5_000 })
    await settle()
    graph.meta.change((doc: any) => { doc.staticBaseline = true })
    promote()
    useModelStore.setState({
      groups: [group('g1', 'changed'), group('g3', 'G3')], domains: [{ id: 'd1', name: 'changed' }, { id: 'd3', name: 'D3' }],
      tags: [{ tagId: 't1', name: 'changed' }, { tagId: 't3', name: 'T3' }], decisionRecords: [decision('r1', 'changed'), decision('r3', 'R3')],
    } as any)
    await vi.waitFor(() => expect(read(graph.meta).groups.g3).toBeTruthy(), { timeout: 5_000 })
    const meta = read(graph.meta)
    const names = (map: Record<string, any>) => Object.fromEntries(Object.entries(map).map(([id, value]) => [id, String(value.name ?? value.title)]))
    expect(names(meta.groups)).toEqual({ g1: 'changed', g3: 'G3' })
    expect(names(meta.domains)).toEqual({ d1: 'changed', d3: 'D3' })
    expect(names(meta.tagSnapshots)).toEqual({ t1: 'changed', t3: 'T3' })
    expect(names(meta.decisionRecords)).toEqual({ r1: 'changed', r3: 'R3' })
    expect([...meta.deletedDecisionRecordIds]).toEqual(['r2'])
  }, 30_000)

  it.each(['after', 'just before', 'long before'])('a closed diagram renamed %s the announcement: its document has the name', async (when) => {
    const { graph, server, id, handle, promote } = await withClosedDiagram()
    if (when === 'long before') server.durable = (documentId) => documentId !== graph.shard.documentId
    const rename = () => useModelStore.getState().updateDiagram(id, { name: 'New name' } as any)
    if (when !== 'after') rename()
    if (when === 'long before') {
      await vi.waitFor(() => expect(String(read(graph.shard).diagrams[id].name)).toBe('New name'), { timeout: 5_000 })
      await settle()
      expect(String(read(handle).name), 'void-run guard: the registry alone has it').toBe('Old name')
    }
    promote()
    if (when === 'after') { rename(); expect(await owedNow(), 'never Synced over it').toBeGreaterThan(0) }
    await vi.waitFor(() => expect(String(read(handle).name)).toBe('New name'), { timeout: 8_000 })
    graph.shard.change((doc: any) => { doc.diagrams[id].objectIds = [] })
    await settle()
    expect(useModelStore.getState().diagrams.find((diagram) => diagram.id === id)?.name).toBe('New name')
  }, 40_000)

  it.each(['after', 'just before'])('an object and a connection edited or created %s the announcement: journaled, never Synced', async (when) => {
    const { graph, server, x, link, promote } = await paulsTab()
    server.durable = () => true
    await vi.waitFor(async () => expect(await owedNow()).toBe(0), { timeout: 10_000 })
    if (when === 'after') promote()
    useModelStore.getState().updateObject(x, { name: 'typed' })
    useModelStore.getState().updateConnection(link, { label: 'typed' } as any)
    const created = useModelStore.getState().addObject({ type: 'system', name: 'Z', position: { x: 0, y: 0 }, size: { width: 200, height: 100 } } as any)
    if (when !== 'after') promote()
    await new Promise((resolve) => setTimeout(resolve, 3_000))
    expect(String(read(graph.objects).objects[x].name), 'void-run guard: the fenced document is left alone').toBe('X')
    expect(intentOf('object', x)).toMatchObject({ op: 'upsert', snapshot: { name: 'typed' }, baseline: { name: 'X' } })
    expect(intentOf('connection', link)).toMatchObject({ op: 'upsert', snapshot: { label: 'typed' } })
    expect(intentOf('object', created)).toMatchObject({ op: 'upsert', snapshot: { name: 'Z' } })
    expect(intentOf('object', created)).not.toHaveProperty('baseline')
    expect(await owedNow()).toBeGreaterThan(0)
  }, 30_000)

  it('a closed diagram renamed while its document cannot be reached: never Synced', async () => {
    const { graph, id, promote } = await withClosedDiagram()
    graph.shard.change((doc: any) => { doc.diagrams[id].docUrl = generateAutomergeUrl() })
    await settle()
    await vi.waitFor(async () => expect(await owedNow()).toBe(0), { timeout: 10_000 })
    promote()
    await settle()
    expect(await owedNow(), 'void-run guard: nothing owed before the rename').toBe(0)
    useModelStore.getState().updateDiagram(id, { name: 'New name' } as any)
    await new Promise((resolve) => setTimeout(resolve, 3_000))
    expect(await owedNow()).toBeGreaterThan(0)
  }, 40_000)

  it('an edit waiting for the reload is still journaled once a delete was written', async () => {
    const { graph, server, x, y, promote } = await paulsTab()
    server.durable = () => true
    promote()
    useModelStore.getState().updateObject(y, { name: 'typed' })
    useModelStore.getState().deleteObject(x)
    await vi.waitFor(() => expect(listed(graph).objects).toEqual([x]), { timeout: 5_000 })
    await settle()
    expect(intentOf('object', y)).toMatchObject({ op: 'upsert', snapshot: { name: 'typed' } })
    expect(await owedNow()).toBeGreaterThan(0)
  }, 30_000)

  const read1 = (meta: any, id: string) => copy(read(meta).decisionRecords[id])
  /** Two decisions with their text, saved; the server lists them without it. */
  async function withPagedDecisions() {
    const tab = await paulsTab()
    const full = (id: string) => ({ id, title: id, status: 'proposed', content: `text of ${id}`, history: [{ status: 'draft', date: 'd1' }, { status: 'proposed', date: 'd2' }], related: ['r9'], links: [] })
    useModelStore.setState({ decisionRecords: [full('r1'), full('r2')] } as any)
    await vi.waitFor(() => expect(Object.keys(read(tab.graph.meta).decisionRecords)).toEqual(['r1', 'r2']), { timeout: 5_000 })
    await settle()
    tab.graph.meta.change((doc: any) => { doc.staticBaseline = true })
    tab.promote()
    const { projectDecisionRecordPage } = await import('./bridge')
    projectDecisionRecordPage([full('r1'), full('r2')].map((record) => ({ ...record, content: '', related: [], history: undefined })) as any, undefined, true)
    return { ...tab, full }
  }

  it('the decisions listed without their text: another edit leaves them whole; one retitled keeps its text', async () => {
    const { graph, y, full } = await withPagedDecisions()
    useModelStore.getState().updateObject(y, { name: 'typed' })
    useModelStore.setState({ tags: [{ tagId: 't1', name: 'T1' }] } as any)
    await vi.waitFor(() => expect(read(graph.meta).tagSnapshots.t1, 'void-run guard').toBeTruthy(), { timeout: 5_000 })
    expect([read1(graph.meta, 'r1'), read1(graph.meta, 'r2')]).toEqual([full('r1'), full('r2')])
    useModelStore.setState({ decisionRecords: useModelStore.getState().decisionRecords.map((record) => (record.id === 'r1' ? { ...record, title: 'Retitled' } : record)) })
    await vi.waitFor(() => expect(String(read1(graph.meta, 'r1').title)).toBe('Retitled'), { timeout: 5_000 })
    expect([read1(graph.meta, 'r1'), read1(graph.meta, 'r2')]).toEqual([{ ...full('r1'), title: 'Retitled' }, full('r2')])
  }, 30_000)

  it('the status of a decision changed before its text has loaded: its history is kept', async () => {
    const { graph } = await withPagedDecisions()
    useModelStore.getState().updateDecisionRecord('r2', { status: 'approved' })
    await vi.waitFor(() => expect(String(read1(graph.meta, 'r2').status)).toBe('approved'), { timeout: 5_000 })
    expect(read1(graph.meta, 'r2').history.map((event: any) => String(event.status)), 'its history is kept').toEqual(['draft', 'proposed', 'approved'])
    expect(String(read1(graph.meta, 'r2').content)).toBe('text of r2')
  }, 30_000)

  it('a decision changed here and deleted by Marie before it is written: it stays deleted', async () => {
    const { graph } = await withPagedDecisions()
    useModelStore.getState().updateDecisionRecord('r1', { title: 'typed' })
    graph.meta.change((doc: any) => { delete doc.decisionRecords.r1; doc.deletedDecisionRecordIds = ['r1'] })
    useModelStore.setState({ tags: [{ tagId: 't1', name: 'T1' }] } as any)
    await vi.waitFor(() => expect(read(graph.meta).tagSnapshots.t1, 'void-run guard').toBeTruthy(), { timeout: 5_000 })
    expect(read(graph.meta).decisionRecords.r1).toBeUndefined()
    expect([...read(graph.meta).deletedDecisionRecordIds]).toEqual(['r1'])
  }, 30_000)

  it('a decision created then deleted, the page being open: gone for everyone; the delete undone, back', async () => {
    const { graph, full } = await withPagedDecisions()
    const before = useModelStore.getState().decisionRecords
    useModelStore.setState({ decisionRecords: [...before, full('r3')] } as any)
    await vi.waitFor(() => expect(read(graph.meta).decisionRecords.r3).toBeTruthy(), { timeout: 5_000 })
    const withThird = useModelStore.getState().decisionRecords
    useModelStore.setState({ decisionRecords: before })
    await vi.waitFor(() => expect(read(graph.meta).decisionRecords.r3).toBeUndefined(), { timeout: 5_000 })
    expect([...read(graph.meta).deletedDecisionRecordIds]).toEqual(['r3'])
    useModelStore.setState({ decisionRecords: withThird })
    await vi.waitFor(() => expect(read(graph.meta).decisionRecords.r3).toBeTruthy(), { timeout: 5_000 })
    expect([...read(graph.meta).deletedDecisionRecordIds]).toEqual([])
  }, 30_000)

  /** Everything saved so far, then a server that confirms nothing more. */
  async function savedThenOffline() {
    const tab = await paulsTab()
    tab.server.durable = () => true
    await vi.waitFor(async () => expect(await owedNow()).toBe(0), { timeout: 10_000 })
    tab.server.durable = (documentId) => documentId === tab.graph.meta.documentId
    return tab
  }

  it('renamed offline, deleted, then back by an undo after the announcement: the new name is journaled, never Synced', async () => {
    const { graph, server, x, promote } = await savedThenOffline()
    useModelStore.getState().updateObject(x, { name: 'renamed offline' })
    await vi.waitFor(() => expect(String(read(graph.objects).objects[x].name)).toBe('renamed offline'), { timeout: 5_000 })
    const { objects, connections } = useModelStore.getState()
    useModelStore.getState().deleteObject(x)
    await vi.waitFor(() => expect(read(graph.objects).objects[x]).toBeUndefined(), { timeout: 5_000 })
    promote()
    server.leftAside = (documentId) => (documentId === graph.objects.documentId ? [x] : undefined)
    useModelStore.setState({ objects, connections })
    await settle()
    expect(intentOf('object', x)).toMatchObject({ op: 'upsert', snapshot: { name: 'renamed offline' }, baseline: { name: 'X' } })
    expect(await owedNow()).toBeGreaterThan(0)
  }, 40_000)

  it('created offline, deleted, then back by an undo after the announcement: journaled as a creation', async () => {
    const { graph, promote } = await savedThenOffline()
    const id = useModelStore.getState().addObject({ type: 'system', name: 'Z', position: { x: 0, y: 0 }, size: { width: 200, height: 100 } } as any)
    await vi.waitFor(() => expect(read(graph.objects).objects[id]).toBeTruthy(), { timeout: 5_000 })
    const { objects } = useModelStore.getState()
    useModelStore.getState().deleteObject(id)
    await vi.waitFor(() => expect(read(graph.objects).objects[id]).toBeUndefined(), { timeout: 5_000 })
    promote()
    useModelStore.setState({ objects })
    await settle()
    expect(intentOf('object', id)).toMatchObject({ op: 'upsert', snapshot: { name: 'Z' } })
    expect(intentOf('object', id)).not.toHaveProperty('baseline')
  }, 40_000)

  it('created offline, deleted after the announcement, the server not having it yet: listed, or it would come back', async () => {
    const { graph, server, promote } = await savedThenOffline()
    const id = useModelStore.getState().addObject({ type: 'system', name: 'Z', position: { x: 0, y: 0 }, size: { width: 200, height: 100 } } as any)
    await vi.waitFor(() => expect(read(graph.objects).objects[id]).toBeTruthy(), { timeout: 5_000 })
    promote()
    expect(server.objects[id], 'void-run guard').toBeUndefined()
    useModelStore.getState().deleteObject(id)
    await vi.waitFor(() => expect(listed(graph).objects).toEqual([id]), { timeout: 5_000 })
  }, 40_000)

  it('renamed then deleted offline, nobody else having touched it: deleted, no question', async () => {
    const { graph, x, promote } = await savedThenOffline()
    useModelStore.getState().updateObject(x, { name: 'renamed offline' })
    await vi.waitFor(() => expect(String(read(graph.objects).objects[x].name)).toBe('renamed offline'), { timeout: 5_000 })
    useModelStore.getState().deleteObject(x)
    await settle()
    promote()
    await vi.waitFor(() => expect(listed(graph).objects).toEqual([x]), { timeout: 5_000 })
  }, 40_000)

  it('renamed offline, then by Marie, then another diagram here: Marie\'s name stays', async () => {
    const { graph, server, id, handle, promote } = await withClosedDiagram()
    const other = useModelStore.getState().addDiagram({ name: 'Other', type: 'context', objectIds: [], connectionIds: [], groupIds: [], layouts: {} } as any)
    await vi.waitFor(() => expect(read(graph.shard).diagrams[other]?.docUrl).toBeTruthy(), { timeout: 8_000 })
    if (useModelStore.getState().currentDiagramId === other) useModelStore.setState({ currentDiagramId: null })
    await vi.waitFor(async () => expect(await owedNow()).toBe(0), { timeout: 10_000 })
    server.durable = (documentId) => documentId !== graph.shard.documentId
    const rename = async (diagram: string, name: string) => {
      useModelStore.getState().updateDiagram(diagram, { name } as any)
      await vi.waitFor(() => expect(String(read(graph.shard).diagrams[diagram].name)).toBe(name), { timeout: 5_000 })
      await new Promise((resolve) => setTimeout(resolve, 2_100))
    }
    await rename(id, 'Paul, first')
    ;(handle as any).change((doc: any) => { doc.name = 'Marie, later' })
    await new Promise((resolve) => setTimeout(resolve, 2_100))
    await rename(other, 'Other, renamed')
    promote()
    await vi.waitFor(() => expect(useModelStore.getState().diagrams.find((diagram) => diagram.id === id)?.name).toBe('Marie, later'), { timeout: 8_000 })
    expect(String(read(handle).name)).toBe('Marie, later')
  }, 60_000)

  it('named by Marie in the same registry after Paul: hers is not written as his', async () => {
    const { graph, server, id, handle, promote } = await withClosedDiagram()
    server.durable = (documentId) => documentId !== graph.shard.documentId
    useModelStore.getState().updateDiagram(id, { name: 'Paul' } as any)
    await vi.waitFor(() => expect(String(read(graph.shard).diagrams[id].name)).toBe('Paul'), { timeout: 5_000 })
    graph.shard.update((doc) => mergeDocs(doc, changeDoc(cloneDoc(doc, { actor: 'ee'.repeat(16) }), (draft: any) => { draft.diagrams[id].name = 'Marie' })))
    expect(String(read(graph.shard).diagrams[id].name), 'void-run guard').toBe('Marie')
    promote()
    await settle()
    await settle()
    expect(String(read(handle).name)).toBe('Old name')
  }, 40_000)

  it('the fenced registry keeps a name replaced since: saved once the diagram\'s document is, and not before', async () => {
    const { graph, server, id, handle, promote } = await withClosedDiagram()
    const diagramDoc = (handle as any).documentId as string
    server.durable = (documentId) => documentId !== graph.shard.documentId && documentId !== diagramDoc
    server.namesAside = (documentId) => (documentId === graph.shard.documentId ? [id] : undefined)
    useModelStore.getState().updateDiagram(id, { name: 'B' } as any)
    await vi.waitFor(() => expect(String(read(graph.shard).diagrams[id].name)).toBe('B'), { timeout: 5_000 })
    promote()
    useModelStore.getState().updateDiagram(id, { name: 'C' } as any)
    await vi.waitFor(() => expect(String(read(handle).name)).toBe('C'), { timeout: 8_000 })
    await settle()
    expect(await owedNow(), 'the document is not confirmed').toBeGreaterThan(1)
    server.durable = (documentId) => documentId !== graph.shard.documentId
    await vi.waitFor(async () => expect(await owedNow()).toBe(0), { timeout: 10_000 })
  }, 60_000)

  it('a diagram created or deleted after the announcement: journaled; taken back, nothing is', async () => {
    const { id, promote } = await withClosedDiagram()
    promote()
    const before = useModelStore.getState().diagrams
    useModelStore.getState().deleteDiagram(id)
    expect(intentOf('diagram', id)?.op).toBe('delete')
    expect(await owedNow()).toBeGreaterThan(0)
    useModelStore.setState({ diagrams: before })
    expect(intentOf('diagram', id)).toBeUndefined()
    const created = useModelStore.getState().addDiagram({ name: 'Created', type: 'context', objectIds: [], connectionIds: [], groupIds: [], layouts: {} } as any)
    useModelStore.getState().updateDiagram(created, { name: 'Created, renamed' } as any)
    await settle()
    expect(intentOf('diagram', created)).toMatchObject({ op: 'upsert', snapshot: { name: 'Created, renamed' } })
    expect(intentOf('diagram', created)).not.toHaveProperty('baseline')
    expect(await owedNow()).toBeGreaterThan(0)
    useModelStore.getState().deleteDiagram(created)
    expect(intentOf('diagram', created)).toBeUndefined()
  }, 40_000)

  it('a diagram created after the announcement: a later change of the old registry, or a reconnection, neither forgets it nor writes it there', async () => {
    const { graph, promote } = await withClosedDiagram()
    promote()
    const created = useModelStore.getState().addDiagram({ name: 'Created', type: 'context', objectIds: [], connectionIds: [], groupIds: [], layouts: {} } as any)
    await settle()
    graph.shard.update((doc) => mergeDocs(doc, changeDoc(cloneDoc(doc, { actor: 'ee'.repeat(16) }), (draft: any) => { draft.diagrams.hers = { id: 'hers', name: 'Hers', type: 'context', docUrl: '', objectIds: [], connectionIds: [], groupIds: [] } })))
    window.dispatchEvent(new Event('online'))
    await settle()
    await settle()
    expect(intentOf('diagram', created)?.op).toBe('upsert')
    expect(useModelStore.getState().diagrams.some(({ id }) => id === created)).toBe(true)
    expect(read(graph.shard).diagrams[created]).toBeUndefined()
  }, 40_000)

  it('objects waiting for the reload ask for no new write attempt', async () => {
    const drivers = await import('./residentDebtDriver')
    const create = vi.spyOn(drivers, 'createResidentDebtDriver')
    const { x, promote } = await paulsTab()
    expect(create, 'void-run guard').toHaveBeenCalled()
    const { owed } = create.mock.calls.at(-1)![0]
    promote()
    useModelStore.getState().updateObject(x, { name: 'For the reload' } as any)
    await settle()
    expect(intentOf('object', x)?.op).toBe('upsert')
    expect(owed()).toBe(false)
  }, 30_000)

  it('the server leaves aside a name this browser never gave: nothing to save for it', async () => {
    const { graph, server, promote } = await withClosedDiagram()
    server.durable = (documentId) => documentId !== graph.shard.documentId
    const mine = useModelStore.getState().addDiagram({ name: 'Mine', type: 'context', objectIds: [], connectionIds: [], groupIds: [], layouts: {} } as any)
    await vi.waitFor(() => expect(read(graph.shard).diagrams[mine]?.docUrl).toBeTruthy(), { timeout: 8_000 })
    await vi.waitFor(async () => expect(await owedNow(), 'void-run guard: the registry waits').toBeGreaterThan(0), { timeout: 5_000 })
    server.namesAside = (documentId) => (documentId === graph.shard.documentId ? ['hers'] : undefined)
    promote()
    await vi.waitFor(async () => expect(await owedNow()).toBe(0), { timeout: 15_000 })
  }, 60_000)

  it('a comment on a diagram created after the announcement is journaled with it', async () => {
    const { promote } = await withClosedDiagram()
    promote()
    const created = useModelStore.getState().addDiagram({ name: 'Created', type: 'context', objectIds: [], connectionIds: [], groupIds: [], layouts: {} } as any)
    useModelStore.setState({ currentDiagramId: created })
    await settle()
    useModelStore.setState({ comments: [{ id: 'c1', diagramId: created, text: 'Paul', author: 'Paul', createdAt: '2026-01-01', resolved: false, replies: [] }] } as any)
    await settle()
    expect(intentOf('comment', 'c1')?.op).toBe('upsert')
  }, 40_000)

  it('a connection the layout deduces is not an edit; a field taken off a decision is', async () => {
    const { graph, x, y, promote } = await paulsTab()
    const decision = { id: 'd1', number: 1, title: 'D', summary: '', status: 'approved', author: '', ownerId: 'paul', createdAt: '2026-01-01', updatedAt: '2026-01-01', content: '', related: [] }
    useModelStore.setState({ decisionRecords: [decision] } as any)
    await vi.waitFor(() => expect(read(graph.meta).decisionRecords.d1).toBeTruthy(), { timeout: 5_000 })
    promote()
    await settle()
    const { ownerId: _off, ...rest } = decision
    useModelStore.setState(({ connections }) => ({
      connections: [...connections, { id: 'lower-1', fromId: x, toId: y, kind: 'lower' }], decisionRecords: [rest],
    }) as any)
    await settle()
    expect(intentOf('connection', 'lower-1')).toBeUndefined()
    expect(copy(read(graph.meta)).decisionRecords.d1).toEqual(rest)
  }, 30_000)
})
