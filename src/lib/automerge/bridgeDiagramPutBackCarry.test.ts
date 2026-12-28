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
 * A diagram renamed then given its previous name again, when the default
 * version changes before the server confirmed it. Fixture of
 * bridgeRepointCarryQa.test.ts: the real bridge under boot-from-server.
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
  resolvedWorkspaceFor,
} from './workspaceBinding'
import { createMemoryKvStore, workspaceKvStore, __setWorkspaceKvBaseForTest } from '../modelQuery/kvStore'
import { useModelStore } from '../../stores/modelStore'
import { useAutomergeStatus } from '../../stores/automergeStatusStore'
import { useEpochOverridesStore } from '../../stores/epochOverridesStore'
import { loadRepointOverrides } from './repointOverrides'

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
const peer = 'server-peer' as PeerId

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

async function settleWrites(): Promise<void> {
  for (const ms of [300, 0, 0, 100, 0, 0]) await new Promise((resolve) => setTimeout(resolve, ms))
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

function addDiagram(name: string): string {
  return useModelStore.getState().addDiagram({
    name, type: 'context', objectIds: [], connectionIds: [], groupIds: [], layouts: {},
  } as any)
}

const intentOf = (kind: string, id: string) =>
  pendingEntityIntents.folded(KEY).find((intent) => intent.kind === kind && intent.id === id)

/** `field` of `id` kept out of V2 is recorded (the durable store) and
 * offered (the review's rows), with what was typed and what V2 kept. */
async function offeredBack(id: string, field: string, mine: unknown, theirs: unknown): Promise<void> {
  await vi.waitFor(async () => {
    const rows = await loadRepointOverrides(workspaceKvStore())
    expect(rows.find((row) => row.entityId === id && row.path[2] === field), 'recorded for its author')
      .toMatchObject({ lateValue: mine, currentValueAtForward: theirs, reason: 'leaf', source: 'repoint' })
  }, { timeout: 12_000 })
  expect(useEpochOverridesStore.getState().rows.some((row) => row.entityId === id && row.path[2] === field), 'offered in the review').toBe(true)
}

describe('a diagram name put back, then the default version changes', () => {
  beforeEach(async () => {
    const { __resetBootCachedRootFallbackForTest } = await import('./bridge')
    __resetBootCachedRootFallbackForTest()
    pendingEntityIntents.__forgetInMemoryForTest(KEY)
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
    // Another session beginning clears any withhold (a fresh page load).
    repoModule.activeDocumentShare.beginSession('qa: next test')
    repoModule.activeDocumentShare.endSession()
    holdWorkspaceOn(null)
    __resetWorkspaceBindingFramesForTest()
    __resetResolvedWorkspacesForTest()
    __setWorkspaceKvBaseForTest(null)
    localStorage.clear()
    vi.restoreAllMocks()
  })

  /** V1 holds « Original »; the server confirmed it. */
  async function opened(): Promise<{ v1: Graph; v2: Graph; id: string; follow: (inV2: string) => Promise<void> }> {
    const v1 = versionGraph()
    const v2 = versionGraph()
    await boot(v1, 'V1')
    const id = addDiagram('Original')
    await vi.waitFor(() => expect(intentOf('diagram', id)?.sent?.workspace).toBe('default/V1'), { timeout: 5_000 })
    pendingEntityIntents.releaseSent(KEY, 'default/V1', () => true)
    expect(intentOf('diagram', id), 'void-run guard: confirmed').toBeUndefined()
    return {
      v1, v2, id,
      async follow(inV2) {
        const copied = JSON.parse(JSON.stringify(read(v1.shard).diagrams[id]))
        v2.shard.change((doc: any) => { doc.diagrams[id] = { ...copied, name: inV2, type: 'context' } })
        vi.spyOn(repoModule, 'askCurrentVersion').mockResolvedValue('V2')
        vi.spyOn(repoModule, 'getRootHandle').mockImplementation(async () => {
          rememberResolvedWorkspace(REF, { landscapeId: 'default', versionId: 'V2' }, { from: 'root-fetch', rootUrl: v2.root.url })
          return v2.root as any
        })
        vi.spyOn(repoModule, 'findModelMetaHandle').mockResolvedValue(v2.meta as any)
        vi.spyOn(repoModule, 'getRegistryShardHandles').mockResolvedValue([v2.shard] as any)
        noteWorkspaceBinding({ landscapeId: 'default', versionId: 'V2' }, {})
        await vi.waitFor(() => expect(resolvedWorkspaceFor(REF)?.versionId).toBe('V2'), { timeout: 8_000 })
        await settleWrites()
        await new Promise((resolve) => setTimeout(resolve, 1_500))
      },
    }
  }
  const rename = (id: string, patch: Record<string, unknown>) => useModelStore.getState().updateDiagram(id, patch as any)
  const nameNow = (id: string) => useModelStore.getState().diagrams.find((d) => d.id === id)?.name

  for (const connected of [true, false]) {
    const how = connected ? 'connected' : 'offline'
    const connect = () => {
      if (!connected) return
      vi.spyOn(repo, 'peers', 'get').mockReturnValue([peer])
      vi.spyOn(durableSync, 'acknowledgeDurableDocumentHeads').mockImplementation(async (documents) =>
        documents.map(({ documentId }) => ({ documentId, durable: false, missing: true })))
    }

    it.each([['at once', 0], ['once the first is written', 400]])(`${how}, put back %s: V2 holds the name given up, the last one is written there`, async (_when, pause) => {
      const { v2, id, follow } = await opened()
      connect()
      rename(id, { name: 'Given up' })
      await new Promise((resolve) => setTimeout(resolve, pause))
      rename(id, { name: 'Original' })
      await settleWrites()
      await follow('Given up')
      expect([nameNow(id), read(v2.shard).diagrams[id].name]).toEqual(['Original', 'Original'])
    }, 25_000)

    // A limit, as before this change: once written, the name is no longer asserted by a
    // later edit (it would undo a colleague's). Under boot-from-server no screen
    // changes a type: the history panel leaves it alone there.
    it(`${how}, put back, sent, then the type changes: V2 holds the name given up and keeps it (limit)`, async () => {
      const { v2, id, follow } = await opened()
      connect()
      rename(id, { name: 'Given up' })
      await settleWrites()
      rename(id, { name: 'Original' })
      await vi.waitFor(() => expect(intentOf('diagram', id)?.sent?.workspace, 'void-run guard: sent').toBe('default/V1'), { timeout: 5_000 })
      rename(id, { type: 'container' })
      await settleWrites()
      await follow('Given up')
      expect(read(v2.shard).diagrams[id]).toMatchObject({ name: 'Given up', type: 'container' })
    }, 25_000)

    it(`${how}, put back: V2 never saw the name given up, and it does not come back`, async () => {
      const { v2, id, follow } = await opened()
      connect()
      rename(id, { name: 'Given up' })
      rename(id, { name: 'Original' })
      await settleWrites()
      await follow('Original')
      expect([nameNow(id), read(v2.shard).diagrams[id].name]).toEqual(['Original', 'Original'])
      expect(useEpochOverridesStore.getState().rows, 'nothing to offer').toEqual([])
    }, 25_000)

    it(`${how}, put back: V2 holds a colleague's name, hers stays and mine is offered back`, async () => {
      const { v2, id, follow } = await opened()
      connect()
      rename(id, { name: 'Given up' })
      rename(id, { name: 'Original' })
      await settleWrites()
      await follow('Hers')
      expect([nameNow(id), read(v2.shard).diagrams[id].name]).toEqual(['Hers', 'Hers'])
      await offeredBack(id, 'name', 'Original', 'Hers')
    }, 25_000)
  }
})
