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
 * the concurrent-creation fix — a colleague's diagram, created on an ORDINARY
 * workspace, is deleted from the registry by THIS client's next write pass.
 *
 * Under boot-from-server an ordinary workspace's store is not re-projected
 * from the registry shards on a remote change (`projectAll` schedules a server
 * refresh instead, and that refresh waits for 2.5 s without a local edit), so
 * a diagram another writer just placed in a shard is absent from this store.
 * The write pass (`planRegistryWrites`) read that absence as a deletion and
 * removed the entry. Measured on the stack: 24-31 of 40 diagrams created by
 * two concurrent writers vanished.
 *
 * Drives the REAL bridge with REAL Automerge handles
 * (`bridgeDiagramDeleteConvergence.test.ts`'s fixture).
 */

// @vitest-environment jsdom

/* eslint-disable @typescript-eslint/no-explicit-any */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as repoModule from './repo'
import { repo } from './repo'
import { OVERLAY_WRITE_HEAD_VERSION } from './overlayWriteHead'
import { useModelStore } from '../../stores/modelStore'
import { useAutomergeStatus } from '../../stores/automergeStatusStore'
import type { ModelMeta, RegistryShard, RootDoc } from './types'

const kv = new Map<string, unknown>()
vi.mock('../modelQuery/kvStore', () => ({
  workspaceKvStore: () => ({
    get: async (key: string) => kv.get(key),
    set: async (key: string, value: unknown) => { kv.set(key, value) },
    del: async (key: string) => { kv.delete(key) },
    update: async (key: string, fn: (value: unknown) => unknown) => { kv.set(key, fn(kv.get(key))) },
  }),
}))

const mocks = vi.hoisted(() => ({
  fetchDiagramListPage: vi.fn(),
  fetchDiagramMeta: vi.fn(),
  fetchDiagramRender: vi.fn(),
}))
vi.mock('../modelQuery/diagrams', async (importOriginal) => ({
  ...await importOriginal<typeof import('../modelQuery/diagrams')>(),
  fetchDiagramListPage: mocks.fetchDiagramListPage,
}))
vi.mock('../modelQuery/diagramMeta', async (importOriginal) => ({
  ...await importOriginal<typeof import('../modelQuery/diagramMeta')>(),
  fetchDiagramMeta: mocks.fetchDiagramMeta,
}))
vi.mock('../modelQuery/diagramRender', async (importOriginal) => ({
  ...await importOriginal<typeof import('../modelQuery/diagramRender')>(),
  fetchDiagramRender: mocks.fetchDiagramRender,
}))

async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0))
  await new Promise((resolve) => setTimeout(resolve, 0))
}

/** The write scheduler's `normal` trailing edge is 150 ms of REAL time. */
async function settleWrites(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 300))
  await settle()
  await new Promise((resolve) => setTimeout(resolve, 100))
  await settle()
}

const metaOf = (id: string, name = id) => ({ id, name, type: 'container', docUrl: '', objectIds: [], connectionIds: [], groupIds: [] })
const storeDiagram = (id: string, name: string) => ({
  id, name, type: 'container', objectIds: [], connectionIds: [], groupIds: [], layouts: {},
}) as any

function fixture() {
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
  const registryBase = repo.create<RegistryShard>({ diagrams: {} } as RegistryShard)
  registryBase.change((shard: any) => {
    for (const id of ['dg-open', 'dg-other']) shard.diagrams[id] = metaOf(id)
  })
  const root = repo.create<RootDoc>({
    modelUrl: '',
    modelMetaUrl: meta.url,
    shardUrls: [registryBase.url],
  } as unknown as RootDoc)
  vi.spyOn(repoModule, 'getRootHandle').mockResolvedValue(root as any)
  vi.spyOn(repoModule, 'findModelMetaHandle').mockResolvedValue(meta as any)
  vi.spyOn(repoModule, 'getRegistryShardHandles').mockResolvedValue([registryBase] as any)
  vi.spyOn(repoModule, 'getModelShardHandles').mockResolvedValue([] as any)
  return { root, meta, registryBase }
}

const registryIds = (shard: { doc: () => RegistryShard | undefined }) => Object.keys(shard.doc()?.diagrams ?? {}).sort()

describe('the concurrent-creation fix — a colleague\'s creation survives this client\'s write pass', () => {
  beforeEach(async () => {
    kv.clear()
    const { __resetBootCachedRootFallbackForTest } = await import('./bridge')
    __resetBootCachedRootFallbackForTest()
    const { __resetIndexReady } = await import('../modelQuery/offlineIndex')
    __resetIndexReady()
    localStorage.clear()
    vi.clearAllMocks()
    mocks.fetchDiagramRender.mockRejectedValue(new Error('offline in this suite'))
    mocks.fetchDiagramListPage.mockResolvedValue({ items: [], nextCursor: null, total: 0 })
    mocks.fetchDiagramMeta.mockResolvedValue(undefined)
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
      projectedWorkspace: null, error: null, bootFallbackActive: false,
      workspaceContractStale: false,
    })
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    vi.spyOn(repoModule, 'routeWorkspaceNetwork').mockResolvedValue(undefined)
    vi.spyOn(repoModule, 'cachedRootUrlFor').mockReturnValue(null)
    vi.spyOn(repoModule, 'lastAttemptedRootUrlFor').mockReturnValue(null)
  })

  afterEach(async () => {
    const { stopBridge } = await import('./bridge')
    stopBridge()
    vi.restoreAllMocks()
    localStorage.clear()
    kv.clear()
  })

  async function bootOrdinaryBfs() {
    localStorage.setItem('maplespire:bootFromServer', 'true')
    const f = fixture()
    const { startBridge, isRegistrySummaryOnlyActive, isBootFromServerActive } = await import('./bridge')
    await startBridge({ landscapeId: 'ordinary-bfs', versionId: 'current' })
    expect(isBootFromServerActive()).toBe(true)
    expect(isRegistrySummaryOnlyActive()).toBe(false)
    useModelStore.getState().setCurrentDiagram('dg-open')
    await settleWrites()
    // Anti-void: the registry and the store both hold the two seeded diagrams.
    expect(registryIds(f.registryBase)).toEqual(['dg-open', 'dg-other'])
    expect(useModelStore.getState().diagrams.map((d) => d.id).sort()).toEqual(['dg-open', 'dg-other'])
    return f
  }

  it('a remote creation the store has not seen yet is kept by a local rename\'s write pass', async () => {
    const f = await bootOrdinaryBfs()
    // Marie's creation reaches this client's copy of the shard (a merge).
    f.registryBase.change((shard: any) => { shard.diagrams['dg-marie'] = metaOf('dg-marie', 'Marie 00') })
    await settle()
    // The store did not learn it (no shard projection under boot-from-server)…
    expect(useModelStore.getState().diagrams.map((d) => d.id)).not.toContain('dg-marie')

    // …and Paul renames his open diagram: a full write pass.
    useModelStore.getState().updateDiagram('dg-open', { name: 'Paul renamed' })
    await settleWrites()

    expect(f.registryBase.doc()?.diagrams['dg-open']?.name).toBe('Paul renamed')
    expect(registryIds(f.registryBase)).toEqual(['dg-marie', 'dg-open', 'dg-other'])
  })

  it('a remote creation is kept by a local CREATION\'s write pass (the probe\'s sequence)', async () => {
    const f = await bootOrdinaryBfs()
    f.registryBase.change((shard: any) => { shard.diagrams['dg-marie'] = metaOf('dg-marie', 'Marie 00') })
    await settle()
    useModelStore.setState({ diagrams: [...useModelStore.getState().diagrams, storeDiagram('dg-paul', 'Paul 00')] })
    await settleWrites()
    await settleWrites()
    expect(registryIds(f.registryBase)).toEqual(['dg-marie', 'dg-open', 'dg-other', 'dg-paul'])
  })

  it('a colleague\'s RENAME of a diagram this store holds under its older name is not written back over', async () => {
    const f = await bootOrdinaryBfs()
    // Marie renames dg-other; the store still holds it as 'dg-other'.
    f.registryBase.change((shard: any) => { shard.diagrams['dg-other'].name = 'Marie renamed' })
    await settle()
    expect(useModelStore.getState().diagrams.find((d) => d.id === 'dg-other')?.name).toBe('dg-other')

    useModelStore.getState().updateDiagram('dg-open', { name: 'Paul renamed' })
    await settleWrites()

    expect(f.registryBase.doc()?.diagrams['dg-open']?.name).toBe('Paul renamed')
    expect(f.registryBase.doc()?.diagrams['dg-other']?.name).toBe('Marie renamed')
  })

  it('same mechanism, small collections (measured, not affected): a colleague\'s GROUP is kept by this client\'s small-collection write', async () => {
    const f = await bootOrdinaryBfs()
    f.meta.change((meta: any) => {
      meta.groups['g-marie'] = { id: 'g-marie', name: 'Marie group', objectIds: [], autoSize: true, tagAssignments: {}, tagOrder: [] }
    })
    await settle()
    // Anti-void: the store does not hold it when Paul edits.
    expect(useModelStore.getState().groups.map((g) => g.id)).toEqual([])
    useModelStore.getState().addGroup({ name: 'Paul group', objectIds: [] } as any)
    await settleWrites()
    expect(Object.values(f.meta.doc()?.groups ?? {}).map((g: any) => g.name).sort()).toEqual(['Marie group', 'Paul group'])
  })

  it('control: a diagram this client deletes still leaves the registry', async () => {
    const f = await bootOrdinaryBfs()
    f.registryBase.change((shard: any) => { shard.diagrams['dg-marie'] = metaOf('dg-marie', 'Marie 00') })
    await settle()
    useModelStore.getState().deleteDiagram('dg-other')
    await settleWrites()
    await settleWrites()
    expect(registryIds(f.registryBase)).toEqual(['dg-marie', 'dg-open'])
  })
})
