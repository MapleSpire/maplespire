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
 * The journal's carry baseline under a REAL default-version carry: the case that triaging the surviving mutants drove. The
 * fixture is bridgeRepointCarryQa.test.ts's: the REAL bridge under
 * boot-from-server, one Repo and one persisted namespace.
 */

// @vitest-environment jsdom

/* eslint-disable @typescript-eslint/no-explicit-any */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as repoModule from './repo'
import { repo } from './repo'
import { __resetDurabilityNamespacesForTest, durabilityKvStore } from './durabilityNamespace'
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

describe('the carry baseline a seed moves, under a real carry', () => {
  beforeEach(async () => {
    const { __resetBootCachedRootFallbackForTest } = await import('./bridge')
    __resetBootCachedRootFallbackForTest()
    localStorage.clear()
    localStorage.setItem('maplespire:bootFromServer', 'true')
    __setWorkspaceKvBaseForTest(createMemoryKvStore())
    // Each test starts from a page that never bound `current`, with an empty
    // in-memory journal: a real carry binds `default/current` to V2's
    // namespace, and a later test then journaled into V2 and booted V1 (its
    // replay found nothing; measured 21/12/2026).
    __resetDurabilityNamespacesForTest()
    for (const key of [KEY, 'default/V1', 'default/V2']) pendingEntityIntents.__forgetInMemoryForTest(key)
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
    __resetDurabilityNamespacesForTest()
    __setWorkspaceKvBaseForTest(null)
    const { __setServerFetchForTest } = await import('../modelQuery/server')
    __setServerFetchForTest(null)
    localStorage.clear()
    vi.restoreAllMocks()
  })

  /** The default moves to V2; returns the answer that releases the follow. */
  function followTo(v2: Graph): () => void {
    let answer: (versionId: string) => void = () => undefined
    vi.spyOn(repoModule, 'askCurrentVersion').mockImplementation(() => new Promise((resolve) => { answer = resolve }))
    vi.spyOn(repoModule, 'getRootHandle').mockImplementation(async () => {
      rememberResolvedWorkspace(REF, { landscapeId: 'default', versionId: 'V2' }, { from: 'root-fetch', rootUrl: v2.root.url })
      return v2.root as any
    })
    vi.spyOn(repoModule, 'findModelMetaHandle').mockResolvedValue(v2.meta as any)
    vi.spyOn(repoModule, 'getRegistryShardHandles').mockResolvedValue([v2.shard] as any)
    noteWorkspaceBinding({ landscapeId: 'default', versionId: 'V2' }, {})
    return () => answer('V2')
  }

  const seen = (id: string, over: Record<string, unknown> = {}) => ({
    id, type: 'system', name: 'drawn', description: 'd', position: { x: 0, y: 0 }, size: { width: 200, height: 100 }, ...over,
  })

  // V1 face: the same replayed written-then-typed edit and the same
  // seed, but no carry: writes resume in V1. Closed since: the edit is
  // planned over a copy that holds the field already written, so the seed no
  // longer reads it as typed. Before, it was written over the colleague's.
  it('V1 face: a written-then-typed replay seeded from a read model holding a colleague\'s later change to the written field: the colleague\'s value stays in the document', async () => {
    const v1 = versionGraph()
    const id = 'o-rc15-rc17-v1'
    await durabilityKvStore().set('pending-entity-intents:v4:tab:dead-tab', [{
      workspaceKey: KEY, revision: 1, recordedAt: 1_000, kind: 'object', op: 'upsert', id,
      snapshot: seen(id, { name: 'A replayed', shortDescription: 'G unsent' }),
      baseline: seen(id),
      carryBaseline: seen(id, { name: 'A replayed' }),
      typed: ['name', 'shortDescription'],
    }])
    await durabilityKvStore().set('pending-entity-intents:v4:tabs', ['dead-tab'])
    const bridge = await import('./bridge')
    await boot(v1, 'V1')
    bridge.__pauseWritesAsByHopForTest(true)
    await vi.waitFor(() => expect((window as any).__bridgeDebug?.().dirtyObj, 'void-run guard: replayed, pending').toBe(1), { timeout: 5_000 })
    await settleWrites()
    bridge.seedObjectForEdit(seen(id, { name: 'B by a colleague' }) as any)
    bridge.__pauseWritesAsByHopForTest(false)
    // A write pass: an edit of another object.
    const other = 'o-rc15-rc17-v1-other'
    bridge.seedObjectForEdit(seen(other) as any)
    useModelStore.setState({ selectedItems: [{ type: 'object', id: other }] } as any)
    useModelStore.getState().updateObject(other, { name: 'other edited' } as any)
    await vi.waitFor(() => expect(read(v1.objectHead).objects[other]?.name, 'void-run guard: a write pass ran').toBe('other edited'), { timeout: 8_000 })
    await vi.waitFor(() => expect(read(v1.objectHead).objects[id]?.shortDescription, 'void-run guard: the replayed edit written').toBe('G unsent'), { timeout: 5_000 })
    await settleWrites()
    const doc = read(v1.objectHead).objects[id]
    expect({ name: doc?.name, shortDescription: doc?.shortDescription }, 'V1\'s document')
      .toEqual({ name: 'B by a colleague', shortDescription: 'G unsent' })
  }, 40_000)

  it('V1 face, a CONNECTION: a written-then-typed replay seeded from a read model holding a colleague\'s later change to the written field: the colleague\'s value stays in the document', async () => {
    const v1 = versionGraph()
    const id = 'k-rc15-rc17-v1'
    const line = (cid: string, over: Record<string, unknown> = {}) => ({ id: cid, fromId: 'o-x', toId: 'o-y', label: 'drawn', description: 'd', ...over })
    await durabilityKvStore().set('pending-entity-intents:v4:tab:dead-tab', [{
      workspaceKey: KEY, revision: 1, recordedAt: 1_000, kind: 'connection', op: 'upsert', id,
      snapshot: line(id, { label: 'A replayed', technology: 'G unsent' }),
      baseline: line(id),
      carryBaseline: line(id, { label: 'A replayed' }),
      typed: ['label', 'technology'],
    }])
    await durabilityKvStore().set('pending-entity-intents:v4:tabs', ['dead-tab'])
    const bridge = await import('./bridge')
    await boot(v1, 'V1')
    bridge.__pauseWritesAsByHopForTest(true)
    await vi.waitFor(() => expect((window as any).__bridgeDebug?.().dirtyConn, 'void-run guard: replayed, pending').toBe(1), { timeout: 5_000 })
    await settleWrites()
    bridge.seedConnectionForEdit(line(id, { label: 'B by a colleague' }) as any)
    bridge.__pauseWritesAsByHopForTest(false)
    const other = 'k-rc15-rc17-v1-other'
    bridge.seedConnectionForEdit(line(other) as any)
    useModelStore.setState({ selectedItems: [{ type: 'connection', id: other }] } as any)
    useModelStore.getState().updateConnection(other, { label: 'other edited' } as any)
    await vi.waitFor(() => expect(read(v1.connectionHead).connections[other]?.label, 'void-run guard: a write pass ran').toBe('other edited'), { timeout: 8_000 })
    await vi.waitFor(() => expect(read(v1.connectionHead).connections[id]?.technology, 'void-run guard: the replayed edit written').toBe('G unsent'), { timeout: 5_000 })
    await settleWrites()
    const doc = read(v1.connectionHead).connections[id]
    expect({ label: doc?.label, technology: doc?.technology }, 'V1\'s document')
      .toEqual({ label: 'B by a colleague', technology: 'G unsent' })
  }, 40_000)

  // Driven through a real carry while triaging surviving mutants,
  // 21/12/2026): a crash replay of an edit WRITTEN then typed again (its
  // carry baseline holds the written name, its merge baseline the name seen
  // before the series), seeded with no overlay entry from a read model where
  // a colleague changed the written name since, then the default version
  // moves before the write. The colleague's name stays in V2 and the field
  // typed after the write is carried. Red when the seed moves the carry
  // baseline's name to the colleague's (the pending edit keeps this tab's
  // name, which then read as typed over V2); develop 38c8f3c33 keeps it too.
  it('a written-then-typed replay seeded from a read model holding a colleague\'s change to the written field, then carried: the colleague\'s value stays in the new version', async () => {
    const v1 = versionGraph()
    const v2 = versionGraph()
    const id = 'o-rc15-carry-n18'
    await durabilityKvStore().set('pending-entity-intents:v4:tab:dead-tab', [{
      workspaceKey: KEY, revision: 1, recordedAt: 1_000, kind: 'object', op: 'upsert', id,
      snapshot: seen(id, { name: 'A replayed', shortDescription: 'G unsent' }),
      baseline: seen(id),
      carryBaseline: seen(id, { name: 'A replayed' }),
      typed: ['name', 'shortDescription'],
    }])
    await durabilityKvStore().set('pending-entity-intents:v4:tabs', ['dead-tab'])
    const bridge = await import('./bridge')
    await boot(v1, 'V1')
    bridge.__pauseWritesAsByHopForTest(true)
    await vi.waitFor(() => expect((window as any).__bridgeDebug?.().dirtyObj, 'void-run guard: replayed, pending').toBe(1), { timeout: 5_000 })
    await settleWrites()
    const onServer = seen(id, { name: 'B by a colleague' })
    bridge.seedObjectForEdit(JSON.parse(JSON.stringify(onServer)) as any)
    v2.objectHead.change((doc: any) => { doc.objects[id] = JSON.parse(JSON.stringify(onServer)) })
    const release = followTo(v2)
    bridge.__pauseWritesAsByHopForTest(false)
    release()
    await vi.waitFor(() => expect(read(v2.objectHead).objects[id]?.shortDescription, 'void-run guard: carried and written in V2').toBe('G unsent'), { timeout: 12_000 })
    await settleWrites()
    await settleWrites()
    const doc = read(v2.objectHead).objects[id]
    expect({ name: doc?.name, shortDescription: doc?.shortDescription }, 'V2\'s document')
      .toEqual({ name: 'B by a colleague', shortDescription: 'G unsent' })
    const rows = await loadRepointOverrides(workspaceKvStore())
    // Her own name, never confirmed, is offered beside his.
    expect(rows.filter((row) => row.entityId === id).map((row) => [row.path[2], row.lateValue]), 'her name only').toEqual([['name', 'A replayed']])
  }, 40_000)

  // 21/12/2026: the same shape with
  // no keystroke between the seed and the carry. The replay's edit base is
  // the server's copy of the written name, so the seed moves the edit's
  // name to the colleague's; the carry then reads the journal's snapshot
  // against the carry baseline. Red when the snapshot keeps this tab's
  // stale name while the carry baseline moved: V2 got this tab's name over
  // the colleague's, with no review row.
  it('a written-then-typed replay whose server copy holds the written value, seeded from a read model holding a colleague\'s later change, then carried before any keystroke: the colleague\'s value stays in the new version', async () => {
    const v1 = versionGraph()
    const v2 = versionGraph()
    const id = 'o-rc15-carry-b2'
    // The server already holds this tab's written name and its witness says
    // so: the replay's edit base is that copy, not the merge baseline.
    const { __setServerFetchForTest } = await import('../modelQuery/server')
    localStorage.setItem('maplespire:serverReadModel', 'true')
    let witnessAsked = 0
    __setServerFetchForTest(async (url) => {
      if (new URL(String(url), 'http://x').pathname !== '/api/model/durability-witness') throw new TypeError('Failed to fetch')
      witnessAsked += 1
      return new Response(JSON.stringify({
        landscapeId: 'default', versionId: 'V1', absenceProvable: false, batches: {},
        objects: { [id]: seen(id, { name: 'A replayed' }) }, connections: {},
      }))
    })
    await durabilityKvStore().set('pending-entity-intents:v4:tab:dead-tab', [{
      workspaceKey: KEY, revision: 1, recordedAt: 1_000, kind: 'object', op: 'upsert', id,
      snapshot: seen(id, { name: 'A replayed', shortDescription: 'G unsent' }),
      baseline: seen(id),
      carryBaseline: seen(id, { name: 'A replayed' }),
      typed: ['name', 'shortDescription'],
    }])
    await durabilityKvStore().set('pending-entity-intents:v4:tabs', ['dead-tab'])
    const bridge = await import('./bridge')
    await boot(v1, 'V1')
    bridge.__pauseWritesAsByHopForTest(true)
    await vi.waitFor(() => expect((window as any).__bridgeDebug?.().dirtyObj, 'void-run guard: replayed, pending').toBe(1), { timeout: 5_000 })
    await settleWrites()
    const onServer = seen(id, { name: 'B by a colleague' })
    bridge.seedObjectForEdit(JSON.parse(JSON.stringify(onServer)) as any)
    v2.objectHead.change((doc: any) => { doc.objects[id] = JSON.parse(JSON.stringify(onServer)) })
    const release = followTo(v2)
    bridge.__pauseWritesAsByHopForTest(false)
    release()
    await vi.waitFor(() => expect(read(v2.objectHead).objects[id]?.shortDescription, 'void-run guard: carried and written in V2').toBe('G unsent'), { timeout: 12_000 })
    await settleWrites()
    await settleWrites()
    expect(witnessAsked, 'void-run guard: the witness answered').toBeGreaterThan(0)
    const doc = read(v2.objectHead).objects[id]
    expect({ name: doc?.name, shortDescription: doc?.shortDescription }, 'V2\'s document')
      .toEqual({ name: 'B by a colleague', shortDescription: 'G unsent' })
    const rows = await loadRepointOverrides(workspaceKvStore())
    // Her own name, never confirmed, is offered beside his.
    expect(rows.filter((row) => row.entityId === id).map((row) => [row.path[2], row.lateValue]), 'her name only').toEqual([['name', 'A replayed']])
  }, 40_000)
  // 21/12/2026: the
  // same seed, then the tab dies with the seeded record persisted, and a
  // colleague changes the entity again before the reload. The crash replay
  // merges the record's snapshot against its merge baseline: red when the
  // seed moved the snapshot but not the merge baseline (every moved field
  // then read as typed here, and the replay wrote the colleague's OLDER
  // values over their later ones).
  it('a seeded record replayed after a crash over a colleague\'s later values: the colleague\'s values stay, and this tab\'s typed field is written', async () => {
    const v1 = versionGraph()
    const id = 'o-rc15-crash-b3'
    const { __setServerFetchForTest } = await import('../modelQuery/server')
    localStorage.setItem('maplespire:serverReadModel', 'true')
    let serverCopy: Record<string, unknown> = seen(id, { name: 'A replayed' })
    let witnessAsked = 0
    __setServerFetchForTest(async (url) => {
      if (new URL(String(url), 'http://x').pathname !== '/api/model/durability-witness') throw new TypeError('Failed to fetch')
      witnessAsked += 1
      return new Response(JSON.stringify({
        landscapeId: 'default', versionId: 'V1', absenceProvable: false, batches: {},
        objects: { [id]: serverCopy }, connections: {},
      }))
    })
    await durabilityKvStore().set('pending-entity-intents:v4:tab:dead-tab', [{
      workspaceKey: KEY, revision: 1, recordedAt: 1_000, kind: 'object', op: 'upsert', id,
      snapshot: seen(id, { name: 'A replayed', shortDescription: 'G unsent' }),
      baseline: seen(id),
      carryBaseline: seen(id, { name: 'A replayed' }),
      typed: ['name', 'shortDescription'],
    }])
    await durabilityKvStore().set('pending-entity-intents:v4:tabs', ['dead-tab'])
    const bridge = await import('./bridge')
    await boot(v1, 'V1')
    bridge.__pauseWritesAsByHopForTest(true)
    await vi.waitFor(() => expect((window as any).__bridgeDebug?.().dirtyObj, 'void-run guard: replayed, pending').toBe(1), { timeout: 5_000 })
    await settleWrites()
    expect(witnessAsked, 'void-run guard: the witness answered').toBeGreaterThan(0)
    bridge.seedObjectForEdit(seen(id, { name: 'B by a colleague', description: 'd by a colleague' }) as any)
    // The tab dies with the seeded record on disk (any later persist of the
    // journal writes it as the seed left it).
    const seeded = pendingEntityIntents.serialize(KEY).filter((record) => record.id === id)
    expect(seeded.length, 'void-run guard: the record is still pending').toBe(1)
    bridge.stopBridge()
    for (const key of [KEY, 'default/V1']) pendingEntityIntents.__forgetInMemoryForTest(key)
    await durabilityKvStore().set('pending-entity-intents:v4:tab:dead-tab', [])
    await durabilityKvStore().set('pending-entity-intents:v4:tab:crashed-tab', seeded)
    await durabilityKvStore().set('pending-entity-intents:v4:tabs', ['crashed-tab'])
    // A colleague changes the entity again before the reload.
    const later = seen(id, { name: 'B2 later', description: 'd2 later' })
    v1.objectHead.change((doc: any) => { doc.objects[id] = JSON.parse(JSON.stringify(later)) })
    serverCopy = later
    witnessAsked = 0
    resetStores()
    await boot(v1, 'V1')
    await vi.waitFor(() => expect(read(v1.objectHead).objects[id]?.shortDescription, 'void-run guard: the crash replay wrote this tab\'s typed field').toBe('G unsent'), { timeout: 8_000 })
    await settleWrites()
    const doc = read(v1.objectHead).objects[id]
    expect({ name: doc?.name, description: doc?.description, shortDescription: doc?.shortDescription }, 'V1\'s document after the crash replay')
      .toEqual({ name: 'B2 later', description: 'd2 later', shortDescription: 'G unsent' })
  }, 40_000)
})
