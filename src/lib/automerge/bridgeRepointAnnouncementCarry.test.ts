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
 * An ANNOUNCED follow goes through the carry (2026-12-20)
 * exactly as the binding-driven follow does (same `detachAndFollow`,
 * `followRepoint`, `left` = the version left), and a held tab ignores the
 * announcement. The fixture is copied from bridgeRepointCarryQa.test.ts (the
 * REAL bridge under boot-from-server, one Repo, one persisted namespace); the
 * cases drive `noteRepointAnnouncement` instead of `noteWorkspaceBinding`.
 * Mutants killed by these cases: a `noteDetached` dropped from the
 * announced path, `followedFrom` never set, the `heldWorkspace()`
 * guard dropped.
 */

// @vitest-environment jsdom

/* eslint-disable @typescript-eslint/no-explicit-any */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as repoModule from './repo'
import { repo } from './repo'
import * as switchModule from './switchWorkspace'
import { pendingEntityIntents } from './entityIntents'
import { OVERLAY_WRITE_HEAD_VERSION } from './overlayWriteHead'
import type { ModelMeta, RegistryShard, RootDoc } from './types'
import { setActiveWorkspaceRef, workspaceRefKey, type WorkspaceRef } from './workspace'
import {
  __resetResolvedWorkspacesForTest,
  __resetWorkspaceBindingFramesForTest,
  holdWorkspaceOn,
  rememberResolvedWorkspace,
} from './workspaceBinding'
import { createMemoryKvStore, __setWorkspaceKvBaseForTest } from '../modelQuery/kvStore'
import { useModelStore } from '../../stores/modelStore'
import { useAutomergeStatus } from '../../stores/automergeStatusStore'
import { apiFetch } from '../api/http'
import { pinAliasRoute } from './networkRoute'
import { __resetRepointAnnouncementsForTest, noteRepointAnnouncement } from './repointAnnouncement'

vi.mock('../api/http', async (importOriginal) => ({
  ...await importOriginal<typeof import('../api/http')>(),
  apiFetch: vi.fn(async () => { throw new TypeError('Failed to fetch') }),
}))
const reads = vi.hoisted(() => ({
  fetchDiagramListPage: vi.fn(),
  fetchDiagramMeta: vi.fn(),
  fetchDiagramRender: vi.fn(),
}))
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

function versionGraph() {
  const objectBase = repo.create<Record<string, unknown>>({ objects: {} })
  const connectionBase = repo.create<Record<string, unknown>>({ connections: {} })
  const objectHead = repo.create<Record<string, unknown>>({ objects: {}, writeHeadVersion: 1 })
  const connectionHead = repo.create<Record<string, unknown>>({ connections: {}, writeHeadVersion: 1 })
  const meta = repo.create<ModelMeta>({
    objectShardUrls: [objectBase.url],
    connectionShardUrls: [connectionBase.url],
    editsOverlayWriteHeadVersion: OVERLAY_WRITE_HEAD_VERSION,
    editsObjectShardUrl: objectHead.url,
    editsConnectionShardUrl: connectionHead.url,
    editsObjectShardUrls: [objectHead.url],
    editsConnectionShardUrls: [connectionHead.url],
    groups: {}, domains: {}, tagSnapshots: {}, decisionRecords: {},
    deletedObjectIds: [], deletedConnectionIds: [],
  } as unknown as ModelMeta)
  const shard = repo.create<RegistryShard>({ diagrams: {} } as RegistryShard)
  const root = repo.create<RootDoc>({
    modelUrl: '',
    modelMetaUrl: meta.url,
    shardUrls: [shard.url],
  } as unknown as RootDoc)
  return { root, meta, shard, objectHead, connectionHead }
}
type Graph = ReturnType<typeof versionGraph>

const read = (handle: { doc(): unknown }) => handle.doc() as any

async function boot(graph: Graph, versionId: string, rootDelayMs = 0) {
  vi.spyOn(repoModule, 'getRootHandle').mockImplementation(async () => {
    if (rootDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, rootDelayMs))
    rememberResolvedWorkspace(REF, { landscapeId: 'default', versionId }, { from: 'root-fetch', rootUrl: graph.root.url })
    return graph.root as any
  })
  vi.spyOn(repoModule, 'findModelMetaHandle').mockResolvedValue(graph.meta as any)
  vi.spyOn(repoModule, 'getRegistryShardHandles').mockResolvedValue([graph.shard] as any)
  vi.spyOn(repoModule, 'getModelShardHandles').mockResolvedValue([] as any)
  const { startBridge, isBootFromServerActive } = await import('./bridge')
  await startBridge(REF)
  expect(isBootFromServerActive()).toBe(true)
}

function resetStores() {
  useModelStore.setState({
    objects: [], connections: [], groups: [], domains: [], tags: [],
    diagrams: [], comments: [], flows: [], decisionRecords: [],
    currentDiagramId: null, selectedItems: [], workspaceReadOnly: false,
    pendingDeletedObjectIds: [], pendingDeletedConnectionIds: [],
    pendingDeletedGroupIds: [], pendingDeletedDiagramIds: [],
    deletedDiagramIds: [],
  })
  useAutomergeStatus.setState({
    status: 'connecting', ready: false, visualReady: false, editReady: false,
    projectedWorkspace: null, error: null, bootFallbackActive: false, workspaceRepointNotice: null,
  })
}

const intentOf = (kind: string, id: string) =>
  pendingEntityIntents.folded(KEY).find((intent) => intent.kind === kind && intent.id === id)

describe('RC9QA carry: an announced follow carries like a binding follow', () => {
  beforeEach(async () => {
    const { __resetBootCachedRootFallbackForTest } = await import('./bridge')
    __resetBootCachedRootFallbackForTest()
    localStorage.clear()
    localStorage.setItem('maplespire:bootFromServer', 'true')
    __setWorkspaceKvBaseForTest(createMemoryKvStore())
    setActiveWorkspaceRef(REF)
    reads.fetchDiagramRender.mockRejectedValue(new TypeError('Failed to fetch'))
    reads.fetchDiagramListPage.mockResolvedValue({ items: [], nextCursor: null, total: 0 })
    reads.fetchDiagramMeta.mockResolvedValue(undefined)
    resetStores()
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    vi.spyOn(console, 'info').mockImplementation(() => undefined)
    vi.spyOn(repoModule, 'routeWorkspaceNetwork').mockResolvedValue(undefined)
    vi.spyOn(repoModule, 'cachedRootUrlFor').mockReturnValue(null)
    vi.spyOn(repoModule, 'lastAttemptedRootUrlFor').mockReturnValue(null)
  })

  afterEach(async () => {
    const { stopBridge } = await import('./bridge')
    stopBridge()
    repoModule.activeDocumentShare.beginSession('qa: next test')
    repoModule.activeDocumentShare.endSession()
    holdWorkspaceOn(null)
    pinAliasRoute(null)
    __resetRepointAnnouncementsForTest()
    __resetWorkspaceBindingFramesForTest()
    __resetResolvedWorkspacesForTest()
    __setWorkspaceKvBaseForTest(null)
    localStorage.clear()
    vi.restoreAllMocks()
  })

  const announce = () => noteRepointAnnouncement(
    { landscapeId: 'default', previousVersionId: 'V1', versionId: 'V2', settlesAt: Date.now() + 6_000 }, {},
  )
  const make = (name: string) => useModelStore.getState().addObject({
    type: 'system', name, position: { x: 0, y: 0 }, size: { width: 200, height: 100 },
  } as any)

  it('what was still in the write debounce when the announcement came is carried into V2', async () => {
    const v1 = versionGraph()
    const v2 = versionGraph()
    await boot(v1, 'V1')
    const first = make('Written before')
    await vi.waitFor(() => expect(intentOf('object', first)?.sent?.workspace).toBe('default/V1'), { timeout: 5_000 })
    let answer: (versionId: string) => void = () => undefined
    vi.spyOn(repoModule, 'askCurrentVersion').mockImplementation(() => new Promise((resolve) => { answer = resolve }))
    vi.spyOn(repoModule, 'getRootHandle').mockImplementation(async () => {
      rememberResolvedWorkspace(REF, { landscapeId: 'default', versionId: 'V2' }, { from: 'root-fetch', rootUrl: v2.root.url })
      return v2.root as any
    })
    vi.spyOn(repoModule, 'findModelMetaHandle').mockResolvedValue(v2.meta as any)
    vi.spyOn(repoModule, 'getRegistryShardHandles').mockResolvedValue([v2.shard] as any)
    const noteDetached = vi.spyOn(pendingEntityIntents, 'noteDetached')
    announce()
    expect(noteDetached, 'the announced detach did not mark typed fields offline').toHaveBeenCalledWith(KEY)
    expect(repoModule.activeDocumentShare.isWithheld(v1.objectHead.documentId), 'V1 docs still on the socket').toBe(true)
    const late = make('Written as the tab leaves')
    answer('V2')
    await vi.waitFor(() => expect(read(v2.objectHead).objects[late]?.name, 'lost with the announced follow').toBe('Written as the tab leaves'), { timeout: 10_000 })
  })

  it('what V1 confirmed after the move is carried, and the carry asks V1 (left) by name', async () => {
    const asks: URLSearchParams[] = []
    vi.mocked(apiFetch).mockImplementation(async (input, init) => {
      if (!String(input).includes('/api/automerge/durable-heads')) throw new TypeError('Failed to fetch')
      const query = new URL(String(input), 'http://test').searchParams
      asks.push(query)
      const { documents } = JSON.parse(String(init?.body)) as { documents: Array<{ documentId: string }> }
      return new Response(JSON.stringify({
        documents: documents.map(({ documentId }) => ({ documentId, durable: query.get('default') !== '1' })),
        ...(query.get('default') === '1' ? { defaultVersionId: 'V2' } : {}),
      }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    })
    const v1 = versionGraph()
    const v2 = versionGraph()
    await boot(v1, 'V1')
    const id = make('Typed after the default moved')
    await vi.waitFor(() => expect(intentOf('object', id)?.sent?.workspace).toBe('default/V1'), { timeout: 5_000 })
    await vi.waitFor(() => expect(pendingEntityIntents.holdingFor(KEY), 'void-run guard: the hold is set').toBe('default/V1'), { timeout: 8_000 })
    vi.spyOn(repoModule, 'askCurrentVersion').mockResolvedValue('V2' as never)
    vi.spyOn(repoModule, 'getRootHandle').mockImplementation(async () => {
      rememberResolvedWorkspace(REF, { landscapeId: 'default', versionId: 'V2' }, { from: 'root-fetch', rootUrl: v2.root.url })
      return v2.root as any
    })
    vi.spyOn(repoModule, 'findModelMetaHandle').mockResolvedValue(v2.meta as any)
    vi.spyOn(repoModule, 'getRegistryShardHandles').mockResolvedValue([v2.shard] as any)
    const requeue = vi.spyOn(pendingEntityIntents, 'requeueSent')
    announce()
    await vi.waitFor(() => expect(read(v2.objectHead).objects[id]?.name, 'forgotten at the announced follow').toBe('Typed after the default moved'), { timeout: 10_000 })
    // The carry was told which version the announced follow LEFT (`left`).
    expect(requeue).toHaveBeenCalledWith(KEY, 'default/V2', expect.any(Function), 'default/V1')
    expect(asks.some((query) => query.get('versionId') === 'V1' && query.get('default') === null), 'the carry did not ask V1 (left)').toBe(true)
    expect(pendingEntityIntents.holdingFor(KEY), 'the follow’s hold outlived its carry').toBeNull()
  })

  it('a tab held on V1 (heldWorkspace) ignores the announcement entirely', async () => {
    const v1 = versionGraph()
    await boot(v1, 'V1')
    const reload = vi.spyOn(switchModule, 'reloadWorkspace').mockResolvedValue(undefined as never)
    const detach = vi.spyOn(repoModule, 'detachWorkspaceNetwork')
    holdWorkspaceOn({ landscapeId: 'default', versionId: 'V1' })
    announce()
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(detach).not.toHaveBeenCalled()
    expect(reload).not.toHaveBeenCalled()
  })
})
