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
 * The REAL bridge, on both replay paths: a connection drawn to a frame while
 * the default version moves is carried into the new version. The replay asked
 * only objects whether an end exists, so it set such a connection aside as
 * orphaned. The types require `currentGroupIds`; only this suite sees a call
 * site that passes frames read too early. Same fixture shape as `bridgeResidentDelete.test.ts`.
 *
 * A resident session journals no creation, and replays upserts only over an
 * empty overlay (`maybeReplayEntityIntentsResident`). So its connection comes
 * from the journal an earlier boot-from-server session left in V1.
 */

// @vitest-environment jsdom

/* eslint-disable @typescript-eslint/no-explicit-any */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PeerId } from '@automerge/automerge-repo'
import * as repoModule from './repo'
import { repo } from './repo'
import * as durableSync from './durableSync'
import { pendingEntityIntents } from './entityIntents'
import { OVERLAY_WRITE_HEAD_VERSION } from './overlayWriteHead'
import type { ModelMeta, RegistryShard, RootDoc } from './types'
import { setActiveWorkspaceRef, workspaceRefKey, type WorkspaceRef } from './workspace'
import {
  __resetResolvedWorkspacesForTest,
  __resetWorkspaceBindingFramesForTest,
  holdWorkspaceOn,
  noteWorkspaceBinding,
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
const reads = vi.hoisted(() => ({ fetchDiagramListPage: vi.fn(), fetchDiagramMeta: vi.fn(), fetchDiagramRender: vi.fn() }))
vi.mock('../modelQuery/diagrams', async (importOriginal) => ({
  ...await importOriginal<typeof import('../modelQuery/diagrams')>(),
  fetchDiagramListPage: reads.fetchDiagramListPage,
}))
vi.mock('../modelQuery/diagramMeta', async (importOriginal) => ({
  ...await importOriginal<typeof import('../modelQuery/diagramMeta')>(),
  fetchDiagramMeta: reads.fetchDiagramMeta,
}))
vi.mock('../modelQuery/diagramRender', async (importOriginal) => ({
  ...await importOriginal<typeof import('../modelQuery/diagramRender')>(),
  fetchDiagramRender: reads.fetchDiagramRender,
}))

const REF: WorkspaceRef = { landscapeId: 'default', versionId: 'current' }
const KEY = workspaceRefKey(REF)
const shardsByUrl = new Map<string, unknown>()
const read = (handle: { doc(): unknown }) => handle.doc() as any
const copy = (from: unknown) => JSON.parse(JSON.stringify(from))

const frame = (id: string) => ({
  id, name: id, objectIds: [], color: '#888888', tagAssignments: {}, tagOrder: [],
  position: { x: 0, y: 0 }, size: { width: 400, height: 300 },
})

function versionGraph(frames: string[], bootFromServer: boolean) {
  const objects = repo.create<Record<string, unknown>>({ objects: {}, ...(bootFromServer ? { writeHeadVersion: 1 } : {}) })
  const connections = repo.create<Record<string, unknown>>({ connections: {}, ...(bootFromServer ? { writeHeadVersion: 1 } : {}) })
  shardsByUrl.set(objects.url, objects)
  shardsByUrl.set(connections.url, connections)
  const base = (key: string) => repo.create<Record<string, unknown>>({ [key]: {} }).url
  const meta = repo.create<ModelMeta>({
    objectShardUrls: [bootFromServer ? base('objects') : objects.url],
    connectionShardUrls: [bootFromServer ? base('connections') : connections.url],
    ...(bootFromServer ? { editsOverlayWriteHeadVersion: OVERLAY_WRITE_HEAD_VERSION } : {}),
    ...(bootFromServer ? {
      editsObjectShardUrl: objects.url, editsObjectShardUrls: [objects.url],
      editsConnectionShardUrl: connections.url, editsConnectionShardUrls: [connections.url],
    } : {}),
    groups: Object.fromEntries(frames.map((id) => [id, frame(id)])),
    domains: {}, tagSnapshots: {}, decisionRecords: {}, deletedObjectIds: [], deletedConnectionIds: [],
  } as unknown as ModelMeta)
  const shard = repo.create<RegistryShard>({ diagrams: {} } as RegistryShard)
  const root = repo.create<RootDoc>({ modelUrl: '', modelMetaUrl: meta.url, shardUrls: [shard.url] } as unknown as RootDoc)
  return { root, meta, shard, objects, connections }
}
type Graph = ReturnType<typeof versionGraph>

function mount(graph: Graph, versionId: string, bootFromServer: boolean) {
  vi.spyOn(repoModule, 'getRootHandle').mockImplementation(async () => {
    rememberResolvedWorkspace(REF, { landscapeId: 'default', versionId }, { from: 'root-fetch', rootUrl: graph.root.url })
    return graph.root as any
  })
  vi.spyOn(repoModule, 'findModelMetaHandle').mockResolvedValue(graph.meta as any)
  vi.spyOn(repoModule, 'getRegistryShardHandles').mockResolvedValue([graph.shard] as any)
  vi.spyOn(repoModule, 'getModelShardHandles').mockImplementation(async (urls: readonly string[]) =>
    (bootFromServer ? [] : urls.map((url) => shardsByUrl.get(url))) as any)
}

/** Marie draws g1 → `to` in V1 (a frame she draws too if `to` is 'fresh'),
 * then the bridge follows the default to V2, whose frames are `framesInV2`. */
async function carry(bootFromServer: boolean, framesInV2: string[], to: 'g2' | 'fresh', arrange?: (v2: Graph) => () => Promise<unknown>) {
  let whileAsked: (() => Promise<unknown>) | undefined
  localStorage.setItem('maplespire:bootFromServer', String(bootFromServer))
  if (bootFromServer) localStorage.setItem('maplespire:serverReadModel', 'true')
  const v1 = versionGraph(['g1', 'g2'], bootFromServer)
  const v2 = versionGraph(framesInV2, bootFromServer)
  const { startBridge, isBootFromServerActive } = await import('./bridge')
  const rowsOf = (id: string) => async () => (await loadRepointOverrides(workspaceKvStore())).filter((row) => row.entityId === id)
  const { __setServerFetchForTest } = await import('../modelQuery/server')
  __setServerFetchForTest(async (url, init) => {
    const parsed = new URL(String(url), 'http://x')
    if (parsed.pathname !== '/api/model/durability-witness') throw new TypeError('Failed to fetch')
    const versionId = parsed.searchParams.get('versionId') ?? ''
    await whileAsked?.()
    const held = versionId === 'V1' ? v1 : v2
    const body = JSON.parse(String(init?.body)) as { objects?: string[]; connections?: string[]; incidentOf?: string[] }
    const pick = (ids: string[] | undefined, from: Record<string, unknown>) =>
      Object.fromEntries((ids ?? []).filter((id) => from[id]).map((id) => [id, copy(from[id])]))
    return new Response(JSON.stringify({
      landscapeId: 'default', versionId, absenceProvable: true, batches: {},
      objects: pick(body.objects, read(held.objects).objects),
      connections: pick(body.connections, read(held.connections).connections),
      incident: Object.fromEntries((body.incidentOf ?? []).map((id) => [id, []])),
    }))
  })
  vi.spyOn(repo, 'peers', 'get').mockReturnValue(['server-peer' as PeerId])
  vi.spyOn(durableSync, 'acknowledgeDurableDocumentHeads').mockRejectedValue(new TypeError('Failed to fetch'))
  if (!bootFromServer) {
    pendingEntityIntents.ledgers(KEY).arrive('default/V1', null)
    if (to === 'fresh') pendingEntityIntents.recordUpsert(KEY, 'group', 'fresh', frame('fresh') as any)
    pendingEntityIntents.recordTyped(KEY, 'connection', 'mine', { id: 'mine', fromId: 'g1', toId: to, type: 'solid' }, undefined)
    whileAsked = arrange?.(v2)
    mount(v2, 'V2', false)
    await startBridge(REF)
    expect(isBootFromServerActive(), 'void-run guard: the path under test').toBe(false)
    return { v2, id: 'mine', end: to, rows: rowsOf('mine') }
  }
  mount(v1, 'V1', true)
  await startBridge(REF)
  expect(isBootFromServerActive(), 'void-run guard: the path under test').toBe(true)
  let answer: (versionId: string) => void = () => undefined
  vi.spyOn(repoModule, 'askCurrentVersion').mockImplementation(() => new Promise((resolve) => { answer = resolve }))
  mount(v2, 'V2', true)
  noteWorkspaceBinding({ landscapeId: 'default', versionId: 'V2' }, {})
  const { id: _id, ...fresh } = frame('fresh')
  const end = to === 'fresh' ? useModelStore.getState().addGroup(fresh as any) : to
  const id = useModelStore.getState().addConnection({ fromId: 'g1', toId: end, label: 'mine', type: 'solid' } as any)
  await vi.waitFor(() => expect(pendingEntityIntents.folded(KEY).some((intent) => intent.id === id), 'journaled').toBe(true))
  answer('V2')
  return { v2, id, end, rows: rowsOf(id) }
}

describe.each([['boot-from-server', true], ['resident', false]] as const)('a connection to a frame, carried on the %s path', (_, bootFromServer) => {
  beforeEach(async () => {
    const { __resetBootCachedRootFallbackForTest } = await import('./bridge')
    __resetBootCachedRootFallbackForTest()
    localStorage.clear()
    __setWorkspaceKvBaseForTest(createMemoryKvStore())
    setActiveWorkspaceRef(REF)
    reads.fetchDiagramRender.mockRejectedValue(new TypeError('Failed to fetch'))
    reads.fetchDiagramListPage.mockResolvedValue({ items: [], nextCursor: null, total: 0 })
    reads.fetchDiagramMeta.mockResolvedValue(undefined)
    useModelStore.setState({
      objects: [], connections: [], groups: [], domains: [], tags: [], diagrams: [], comments: [], flows: [], decisionRecords: [],
      currentDiagramId: null, selectedItems: [], workspaceReadOnly: false,
      pendingDeletedObjectIds: [], pendingDeletedConnectionIds: [], pendingDeletedGroupIds: [], pendingDeletedDiagramIds: [], deletedDiagramIds: [],
    })
    useAutomergeStatus.setState({
      status: 'connecting', ready: false, visualReady: false, editReady: false,
      projectedWorkspace: null, error: null, bootFallbackActive: false, workspaceRepointNotice: null,
    })
    for (const level of ['error', 'warn', 'info'] as const) vi.spyOn(console, level).mockImplementation(() => undefined)
    vi.spyOn(repoModule, 'routeWorkspaceNetwork').mockResolvedValue(undefined)
    vi.spyOn(repoModule, 'cachedRootUrlFor').mockReturnValue(null)
    vi.spyOn(repoModule, 'lastAttemptedRootUrlFor').mockReturnValue(null)
  })

  afterEach(async () => {
    const { stopBridge } = await import('./bridge')
    const { __setServerFetchForTest } = await import('../modelQuery/server')
    __setServerFetchForTest(null)
    stopBridge()
    repoModule.activeDocumentShare.beginSession('frames: next test')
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

  it('both frames are in the new version: written there, nothing to review', async () => {
    const { v2, id, rows } = await carry(bootFromServer, ['g1', 'g2'], 'g2')
    await vi.waitFor(() => expect(read(v2.connections).connections[id], 'written in V2').toMatchObject({ fromId: 'g1', toId: 'g2' }), { timeout: 12_000 })
    expect(await rows()).toEqual([])
  }, 30_000)

  it('the frame is drawn in the same stretch: both are written', async () => {
    const { v2, id, end, rows } = await carry(bootFromServer, ['g1', 'g2'], 'fresh')
    await vi.waitFor(() => expect(read(v2.connections).connections[id], 'written in V2').toMatchObject({ toId: end }), { timeout: 12_000 })
    await vi.waitFor(() => expect(read(v2.meta).groups[end], 'its frame too').toBeTruthy(), { timeout: 12_000 })
    expect(await rows()).toEqual([])
  }, 30_000)

  // The server is asked about a delete, and the frame is written meanwhile: it
  // is then in neither the ModelMeta read before nor the journal read after.
  // The boot-from-server pass reads both after its last await.
  if (!bootFromServer) it('the frame is written while the server is asked about a delete: the connection is too', async () => {
    const { v2, id, end, rows } = await carry(bootFromServer, ['g1', 'g2'], 'fresh', (graph) => {
      pendingEntityIntents.recordDelete(KEY, 'object', 'old', { seen: { id: 'old' } })
      return () => vi.waitFor(() => expect(read(graph.meta).groups.fresh, 'void-run guard: the frame came first').toBeTruthy(), { timeout: 5_000 })
    })
    await vi.waitFor(() => expect(read(v2.connections).connections[id], 'written in V2').toMatchObject({ toId: end }), { timeout: 12_000 })
    expect(await rows()).toEqual([])
  }, 30_000)

  it('the frame is not in the new version: offered for review, not written', async () => {
    const { v2, id, rows } = await carry(bootFromServer, ['g1'], 'g2')
    await vi.waitFor(async () => expect(await rows()).toHaveLength(1), { timeout: 12_000 })
    expect(read(v2.connections).connections[id]).toBeUndefined()
  }, 30_000)
})
