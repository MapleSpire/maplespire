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
 * The gesture that lists a base shard AFTER the write head, through the
 * REAL bridge and the REAL server writer and reader: a workspace as the server
 * creates it (its write head is the only shard), a tab that loads the model
 * shards, and one object more than a shard holds. The new shard goes to the end
 * of the list. The server (AI, Git sync) then changes that object: its writer
 * copies it into the write head, and the older copy stays in the new shard.
 */

// @vitest-environment jsdom

/* eslint-disable @typescript-eslint/no-explicit-any */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as repoModule from './repo'
import * as durableSyncModule from './durableSync'
import { DEFAULT_WORKSPACE_REF } from './workspace'
import { useModelStore } from '../../stores/modelStore'
import { useAutomergeStatus } from '../../stores/automergeStatusStore'
import { buildModelMeta } from '../../../server/src/modelMeta'

// The real server modules. Not `import`: the client's `tsc` would then compile the server they pull in.
const server = import.meta.glob<Record<string, (...args: any[]) => any>>(
  ['../../../server/src/draft/materialize.ts', '../../../server/src/ai/core/entityUpdates.ts'], { eager: true })
const materializeFullModel = server['../../../server/src/draft/materialize.ts']!.materializeFullModel as
  (repo: unknown, rootUrl: string) => Promise<{ objects: Record<string, any>; connections: Record<string, any> }>
const changeEntity = server['../../../server/src/ai/core/entityUpdates.ts']!.changeEntity

// Read by bridge.ts at import, which every test below does dynamically.
vi.stubEnv('VITE_MODEL_SHARD_SIZE', '3')

vi.mock('../modelQuery/kvStore', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../modelQuery/kvStore')>()
  let store = actual.createMemoryKvStore()
  return {
    ...actual,
    workspaceKvStore: () => store,
    __resetMemoryStore: () => { store = actual.createMemoryKvStore() },
  }
})

const object = (id: string) => ({
  id, type: 'container', name: `Container ${id}`, position: { x: 0, y: 0 }, size: { width: 200, height: 100 },
  tagAssignments: {}, tagOrder: [], properties: {}, scope: 'internal', status: 'live',
})
const connection = (id: string, fromId: string, toId: string) => ({ id, fromId, toId, type: 'solid', shape: 'curved' })
const POLL = { timeout: 5_000, interval: 20 }

type Handle = { url: string; doc(): any; change(fn: (doc: any) => void): void }
let created: { objects: Handle[]; connections: Handle[] }

/** Both write heads full (three elements each), as after a first session. */
function workspace() {
  const { repo } = repoModule
  const ids = ['o1', 'o2', 'o3']
  const connectionIds = ['c1', 'c2', 'c3']
  const diagram = { name: 'Diagram d1', type: 'container', objectIds: ids, connectionIds, groupIds: [] }
  const d1 = repo.create<any>({ ...diagram, layouts: {}, comments: {}, flows: {}, checkpoints: [] })
  const registry = repo.create<any>({ diagrams: { d1: { id: 'd1', docUrl: d1.url, ...diagram } } })
  const objectHead = repo.create<any>({ objects: Object.fromEntries(ids.map((id) => [id, object(id)])), writeBatchIds: [] })
  const connectionHead = repo.create<any>({
    connections: { c1: connection('c1', 'o1', 'o2'), c2: connection('c2', 'o2', 'o3'), c3: connection('c3', 'o3', 'o1') }, writeBatchIds: [],
  })
  const meta = repo.create<any>(buildModelMeta({ objectWriteHead: objectHead.url, connectionWriteHead: connectionHead.url }))
  const root = repo.create<any>({ shardUrls: [registry.url], modelMetaUrl: meta.url })
  return { root, registry, objectHead, connectionHead, meta, d1 } as unknown as Record<'root' | 'registry' | 'objectHead' | 'connectionHead' | 'meta' | 'd1', Handle>
}
type Workspace = ReturnType<typeof workspace>

async function boot(ws: Workspace): Promise<void> {
  const known = () => [ws.objectHead, ws.connectionHead, ...created.objects, ...created.connections] as Handle[]
  vi.spyOn(repoModule, 'getRootHandle').mockResolvedValue(ws.root as any)
  vi.spyOn(repoModule, 'getRegistryShardHandles').mockResolvedValue([ws.registry] as any)
  vi.spyOn(repoModule, 'findModelMetaHandle').mockResolvedValue(ws.meta as any)
  vi.spyOn(repoModule, 'getModelShardHandles').mockImplementation(async (urls: readonly string[]) =>
    urls.map((url) => known().find((handle) => handle.url === url)!) as any)
  vi.spyOn(repoModule, 'findDiagramHandle').mockResolvedValue(ws.d1 as any)
  vi.spyOn(repoModule, 'cachedRootUrlFor').mockReturnValue(null)
  vi.spyOn(repoModule, 'lastAttemptedRootUrlFor').mockReturnValue(null)
  const { startBridge } = await import('./bridge')
  await startBridge(DEFAULT_WORKSPACE_REF)
  // Guard against a void run: a sharded RESIDENT boot, the whole model projected.
  expect(useAutomergeStatus.getState().status, String(useAutomergeStatus.getState().error)).not.toBe('error')
  expect(useModelStore.getState().currentDiagramId).toBe('d1')
}

/** What the AI and the Git sync write with. */
const serverWrites = (ws: Workspace, collection: 'objects' | 'connections', id: string, set: Record<string, unknown>) =>
  changeEntity(
    { repo: repoModule.repo as any, rootUrl: ws.root.url, workspace: { landscapeId: 'l', versionId: 'v' }, db: null as any },
    collection, id, (current: object) => ({ next: { ...current, ...set } }))
const serverReads = (ws: Workspace) => materializeFullModel(repoModule.repo, ws.root.url)
const shown = (collection: 'objects' | 'connections', id: string) =>
  (useModelStore.getState()[collection] as any[]).find((entity) => entity.id === id)

describe('a shard this browser adds goes to the end of the list, after the write head', () => {
  beforeEach(async () => {
    const { __resetBootCachedRootFallbackForTest } = await import('./bridge')
    __resetBootCachedRootFallbackForTest()
    ;((await import('../modelQuery/kvStore')) as any).__resetMemoryStore()
    useModelStore.setState({
      objects: [], connections: [], groups: [], diagrams: [], comments: [], flows: [], currentDiagramId: null,
    })
    useAutomergeStatus.setState({
      status: 'connecting', ready: false, visualReady: false, editReady: false,
      projectedWorkspace: null, error: null, bootFallbackActive: false,
    })
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    vi.spyOn(repoModule, 'routeWorkspaceNetwork').mockResolvedValue(undefined)
    created = { objects: [], connections: [] }
    const { createObjectShardHandle, createConnectionShardHandle } = repoModule
    vi.spyOn(repoModule, 'createObjectShardHandle').mockImplementation((initial) => {
      const handle = createObjectShardHandle(initial)
      created.objects.push(handle as any)
      return handle
    })
    vi.spyOn(repoModule, 'createConnectionShardHandle').mockImplementation((initial) => {
      const handle = createConnectionShardHandle(initial)
      created.connections.push(handle as any)
      return handle
    })
    vi.spyOn(durableSyncModule, 'acknowledgeDurableDocumentHeads').mockImplementation(async (documents) =>
      documents.map(({ documentId }) => ({ documentId, durable: true })))
  })

  afterEach(async () => {
    const { stopBridge } = await import('./bridge')
    stopBridge()
    vi.restoreAllMocks()
  })

  /** One element more than the write head takes, in each collection. */
  async function overflow(ws: Workspace) {
    await boot(ws)
    const objectId = useModelStore.getState().addObject({
      type: 'container', name: 'Before', position: { x: 0, y: 0 }, size: { width: 200, height: 100 },
    } as any)
    const connectionId = useModelStore.getState().addConnection({ fromId: 'o1', toId: 'o3', type: 'solid', label: 'Before' } as any)
    await expect.poll(() => [created.objects.length, created.connections.length], POLL).toEqual([1, 1])
    await expect.poll(() => [...ws.meta.doc().objectShardUrls], POLL).toEqual([ws.objectHead.url, created.objects[0]!.url])
    await expect.poll(() => [...ws.meta.doc().connectionShardUrls], POLL).toEqual([ws.connectionHead.url, created.connections[0]!.url])
    expect(ws.meta.doc()).toMatchObject({ editsObjectShardUrl: ws.objectHead.url, editsConnectionShardUrl: ws.connectionHead.url })
    await expect.poll(() => created.objects[0]!.doc().objects[objectId]?.name, POLL).toBe('Before')
    await expect.poll(() => created.connections[0]!.doc().connections[connectionId]?.label, POLL).toBe('Before')
    return { objectId, connectionId }
  }

  it('what the server then writes on that element is what the server reads', async () => {
    const ws = workspace()
    const { objectId, connectionId } = await overflow(ws)
    await serverWrites(ws, 'objects', objectId, { name: 'After' })
    await serverWrites(ws, 'connections', connectionId, { label: 'After' })
    // The state of the defect: the new copy in the head, the old one listed after it.
    expect(ws.objectHead.doc().objects[objectId].name).toBe('After')
    expect(created.objects[0]!.doc().objects[objectId].name).toBe('Before')
    const model = await serverReads(ws)
    expect(model.objects[objectId]).toMatchObject({ name: 'After' })
    expect(model.connections[connectionId]).toMatchObject({ label: 'After' })
  })

  it('and it is what the open tab shows, which leaves it in the head when it saves another element', async () => {
    const ws = workspace()
    const { objectId, connectionId } = await overflow(ws)
    await serverWrites(ws, 'objects', objectId, { name: 'After' })
    await serverWrites(ws, 'connections', connectionId, { label: 'After' })
    await expect.poll(() => shown('objects', objectId)?.name, POLL).toBe('After')
    await expect.poll(() => shown('connections', connectionId)?.label, POLL).toBe('After')

    // Saves the bucket of the write head: a copy routed elsewhere would be deleted from it.
    useModelStore.getState().updateObject('o1', { name: 'Renamed' } as any)
    useModelStore.getState().updateConnection('c1', { label: 'Renamed' } as any)
    await expect.poll(() => ws.objectHead.doc().objects.o1.name, POLL).toBe('Renamed')
    await expect.poll(() => ws.connectionHead.doc().connections.c1.label, POLL).toBe('Renamed')
    expect(ws.objectHead.doc().objects[objectId]?.name).toBe('After')
    expect(ws.connectionHead.doc().connections[connectionId]?.label).toBe('After')
    const model = await serverReads(ws)
    expect(model.objects[objectId]).toMatchObject({ name: 'After' })
    expect(model.connections[connectionId]).toMatchObject({ label: 'After' })
  })

  it('and what the tab then writes on it is what the server reads', async () => {
    const ws = workspace()
    const { objectId, connectionId } = await overflow(ws)
    await serverWrites(ws, 'objects', objectId, { name: 'After' })
    await serverWrites(ws, 'connections', connectionId, { label: 'After' })
    await expect.poll(() => shown('objects', objectId)?.name, POLL).toBe('After')
    useModelStore.getState().updateObject(objectId, { description: 'By the user' } as any)
    useModelStore.getState().updateConnection(connectionId, { description: 'By the user' } as any)
    await expect.poll(async () => (await serverReads(ws)).objects[objectId], POLL).toMatchObject({ name: 'After', description: 'By the user' })
    await expect.poll(async () => (await serverReads(ws)).connections[connectionId], POLL).toMatchObject({ label: 'After', description: 'By the user' })
  })

  /** A tab of a build that ranked the shards by the list deletes the head's copy when it saves. */
  it('and a save of the late shard leaves the copy there, the last one once an older tab has deleted the other', async () => {
    const ws = workspace()
    const { objectId, connectionId } = await overflow(ws)
    await serverWrites(ws, 'objects', objectId, { name: 'After' })
    await serverWrites(ws, 'connections', connectionId, { label: 'After' })
    await expect.poll(() => shown('objects', objectId)?.name, POLL).toBe('After')
    await expect.poll(() => shown('connections', connectionId)?.label, POLL).toBe('After')
    const added = useModelStore.getState().addObject({ type: 'container', name: 'New', position: { x: 0, y: 0 }, size: { width: 200, height: 100 } } as any)
    const connected = useModelStore.getState().addConnection({ fromId: 'o2', toId: 'o1', type: 'solid', label: 'New' } as any)
    await expect.poll(() => created.objects[0]!.doc().objects[added]?.name, POLL).toBe('New')
    await expect.poll(() => created.connections[0]!.doc().connections[connected]?.label, POLL).toBe('New')
    ws.objectHead.change((doc) => { delete doc.objects[objectId] })
    ws.connectionHead.change((doc) => { delete doc.connections[connectionId] })
    const model = await serverReads(ws)
    expect(model.objects[objectId]).toMatchObject({ name: 'Before' })
    expect(model.connections[connectionId]).toMatchObject({ label: 'Before' })
  })

  /** `withLocalDiagramSettings` keeps the setting; the rank keeps the element. One pass writes both. */
  it('and a diagram setting chosen just before the server writes is saved with it, by the same pass', async () => {
    const ws = workspace()
    const { objectId } = await overflow(ws)
    useModelStore.getState().updateDiagram('d1', { skinId: 'studio' } as any)
    useModelStore.getState().updateObject('o1', { name: 'Renamed' } as any)
    await serverWrites(ws, 'objects', objectId, { name: 'After' })
    // A colleague's change of the diagram: the diagrams are read again too, before the pass.
    ws.d1.change((doc) => { doc.description = 'By a colleague' })
    await expect.poll(() => shown('objects', objectId)?.name, { ...POLL, interval: 1 }).toBe('After')
    expect(useModelStore.getState().diagrams.find(({ id }) => id === 'd1')).toMatchObject({ skinId: 'studio', description: 'By a colleague' })
    expect([ws.d1.doc().skinId, ws.objectHead.doc().objects.o1.name], 'the pass has not run yet').toEqual([undefined, 'Container o1'])
    await expect.poll(() => [ws.d1.doc().skinId, ws.objectHead.doc().objects.o1.name], POLL).toEqual(['studio', 'Renamed'])
    expect(shown('objects', objectId)?.name).toBe('After')
    expect((await serverReads(ws)).objects[objectId]).toMatchObject({ name: 'After' })
  })

  /** A failed opening is tried again by itself, on the same page. */
  it('and after the workspace is closed and opened again, the first save takes no copy away', async () => {
    const ws = workspace()
    const { objectId, connectionId } = await overflow(ws)
    const { stopBridge } = await import('./bridge')
    stopBridge()
    useModelStore.setState({ objects: [], connections: [] })
    await serverWrites(ws, 'objects', objectId, { name: 'After' })
    await serverWrites(ws, 'connections', connectionId, { label: 'After' })
    await boot(ws)
    expect(shown('objects', objectId)?.name).toBe('After')
    expect(shown('connections', connectionId)?.label).toBe('After')
    useModelStore.getState().updateObject('o1', { name: 'Renamed' } as any)
    useModelStore.getState().updateConnection('c1', { label: 'Renamed' } as any)
    await expect.poll(() => ws.objectHead.doc().objects.o1.name, POLL).toBe('Renamed')
    await expect.poll(() => ws.connectionHead.doc().connections.c1.label, POLL).toBe('Renamed')
    expect(ws.objectHead.doc().objects[objectId]?.name).toBe('After')
    expect(created.objects[0]!.doc().objects[objectId]?.name).toBe('Before')
    expect(ws.connectionHead.doc().connections[connectionId]?.label).toBe('After')
    expect(created.connections[0]!.doc().connections[connectionId]?.label).toBe('Before')
  })

  it('and an element that the user deletes leaves both shards', async () => {
    const ws = workspace()
    const { objectId, connectionId } = await overflow(ws)
    await serverWrites(ws, 'objects', objectId, { name: 'After' })
    await serverWrites(ws, 'connections', connectionId, { label: 'After' })
    await expect.poll(() => shown('objects', objectId)?.name, POLL).toBe('After')
    await expect.poll(() => shown('connections', connectionId)?.label, POLL).toBe('After')
    useModelStore.getState().deleteConnection(connectionId)
    useModelStore.getState().deleteObject(objectId)
    await expect.poll(async () => (await serverReads(ws)).objects[objectId], POLL).toBeUndefined()
    await expect.poll(async () => (await serverReads(ws)).connections[connectionId], POLL).toBeUndefined()
    expect(created.objects[0]!.doc().objects[objectId]).toBeUndefined()
    expect(created.connections[0]!.doc().connections[connectionId]).toBeUndefined()
  })
})
