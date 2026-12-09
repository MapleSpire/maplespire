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
 * a colleague's concurrent change to the DiagramDoc open
 * here (layouts, view settings, comments, flows, composition…) must survive
 * this client's write passes, which run from a store that boot-from-server
 * does not re-project while its user edits (2.5 s quiet rule, and never in
 * this suite: the server render is offline). And two writers adding/removing
 * members of the same composition list both keep their change (case 2), in
 * the DiagramDoc and in the registry meta.
 *
 * "Marie" is the colleague: her edits are applied straight to the Automerge
 * documents (her own pass would write them there), never to this store.
 * Ordinary workspace (fixture of bridgeOrdinaryReview.test.ts) and summary
 * workspace (fixture of bridgeSummaryViewWrite.test.ts, a diagram made here).
 */

// @vitest-environment jsdom

/* eslint-disable @typescript-eslint/no-explicit-any */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as A from '@automerge/automerge'
import { orderedFlowSteps, planStepMove } from '../flows/stepOrder'
import * as repoModule from './repo'
import { repo } from './repo'
import { OVERLAY_WRITE_HEAD_VERSION } from './overlayWriteHead'
import { DEFAULT_WORKSPACE_REF } from './workspace'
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

async function settleWrites(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 300))
  await settle()
  await new Promise((resolve) => setTimeout(resolve, 100))
  await settle()
}

const metaOf = (id: string, name = id) => ({ id, name, type: 'container', docUrl: '', objectIds: [], connectionIds: [], groupIds: [] })

function modelMeta() {
  const objectBase = repo.create<Record<string, unknown>>({ objects: {} })
  const connectionBase = repo.create<Record<string, unknown>>({ connections: {} })
  const objectHead = repo.create<Record<string, unknown>>({ objects: {}, writeHeadVersion: 1 })
  const connectionHead = repo.create<Record<string, unknown>>({ connections: {}, writeHeadVersion: 1 })
  return repo.create<ModelMeta>({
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
}

function ordinaryFixture() {
  const meta = modelMeta()
  const registryBase = repo.create<RegistryShard>({ diagrams: {} } as RegistryShard)
  registryBase.change((shard: any) => {
    for (const id of ['dg-open', 'dg-other']) shard.diagrams[id] = metaOf(id)
  })
  const root = repo.create<RootDoc>({
    modelUrl: '', modelMetaUrl: meta.url, shardUrls: [registryBase.url],
  } as unknown as RootDoc)
  vi.spyOn(repoModule, 'getRootHandle').mockResolvedValue(root as any)
  vi.spyOn(repoModule, 'findModelMetaHandle').mockResolvedValue(meta as any)
  vi.spyOn(repoModule, 'getRegistryShardHandles').mockResolvedValue([registryBase] as any)
  vi.spyOn(repoModule, 'getModelShardHandles').mockResolvedValue([] as any)
  return { registryBase }
}

function summaryFixture() {
  const meta = modelMeta()
  const writeHead = repo.create<RegistryShard>({ diagrams: {} } as RegistryShard)
  const registryBase = repo.create<RegistryShard>({ diagrams: {} } as RegistryShard)
  const root = repo.create<RootDoc>({
    modelUrl: '', modelMetaUrl: meta.url, shardUrls: [registryBase.url],
    registryWriteUrl: writeHead.url, registrySummaryOnly: true,
  } as unknown as RootDoc)
  vi.spyOn(repoModule, 'getRootHandle').mockResolvedValue(root as any)
  vi.spyOn(repoModule, 'findModelMetaHandle').mockResolvedValue(meta as any)
  vi.spyOn(repoModule, 'getRegistryShardHandles').mockResolvedValue([] as any)
  vi.spyOn(repoModule, 'getModelShardHandles').mockResolvedValue([] as any)
  return { registryBase: undefined as undefined | { doc: () => RegistryShard | undefined } }
}

function resetStore() {
  useModelStore.setState({
    objects: [], connections: [], groups: [], domains: [], tags: [],
    diagrams: [], comments: [], flows: [], decisionRecords: [],
    currentDiagramId: null, selectedItems: [], workspaceReadOnly: false,
    pendingDeletedObjectIds: [], pendingDeletedConnectionIds: [],
    pendingDeletedGroupIds: [], pendingDeletedDiagramIds: [],
    deletedDiagramIds: [],
  })
}

const comment = (id: string, diagramId: string, text = id) => ({
  id, diagramId, type: 'idea', text, position: { x: 1, y: 2 }, author: 'x',
  createdAt: '2026-11-30T00:00:00.000Z', resolved: false, pinned: false, replies: [] as any[],
})
const flow = (id: string, diagramId: string) => ({ id, name: id, diagramId, steps: [] as any[] })
const step = (id: string, order: number) => ({ id, order, type: 'information', title: id })
const reply = (id: string) => ({ id, text: id, author: 'x', createdAt: '2026-11-30T00:00:00.000Z' })
const box = (x: number) => ({ position: { x, y: 0 }, size: { width: 100, height: 50 } })

let landscapeCounter = 0

type Arm = 'ordinary' | 'summary' | 'classic'
/** `classic`: the ordinary workspace with boot-from-server OFF — its store is
 * a live projection of the open document (a control). */
const ARMS: Arm[] = ['ordinary', 'summary', 'classic']
const OPEN: Record<Arm, string> = { ordinary: 'dg-open', summary: 'dg-mine', classic: 'dg-open' }

describe('the DiagramDoc field-level writes: a colleague\'s change to the open DiagramDoc survives this client\'s passes', () => {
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
    resetStore()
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

  /** Boots the arm, opens its diagram, seeds a shared starting state through
   * THIS client (written by its own passes) and returns the open document. */
  async function boot(arm: Arm) {
    if (arm !== 'classic') localStorage.setItem('maplespire:bootFromServer', 'true')
    const f = arm === 'summary' ? summaryFixture() : ordinaryFixture()
    const { startBridge, getActiveDiagramHandle, isRegistrySummaryOnlyActive, isBootFromServerActive } = await import('./bridge')
    const ref = arm === 'summary' ? DEFAULT_WORKSPACE_REF : { landscapeId: `doc-fields-${++landscapeCounter}`, versionId: 'current' }
    // As the app does: the store's placement journal keys on the active ref.
    ;(await import('./workspace')).primeActiveWorkspaceRef(ref)
    await startBridge(ref)
    expect(isBootFromServerActive()).toBe(arm !== 'classic')
    expect(isRegistrySummaryOnlyActive()).toBe(arm === 'summary')
    const id = OPEN[arm]
    if (arm === 'summary') {
      useModelStore.setState({
        diagrams: [...useModelStore.getState().diagrams, { ...metaOf(id), layouts: {} } as any],
      })
      await settleWrites()
    }
    useModelStore.getState().setCurrentDiagram(id)
    if (arm !== 'summary') {
      // Warm-up: the first passes mint and publish the DiagramDocs.
      await settleWrites()
      useModelStore.getState().updateDiagram('dg-other', { description: 'warm-up' } as any)
      await settleWrites()
      await settleWrites()
    }
    await vi.waitFor(() => expect(getActiveDiagramHandle()).not.toBeNull(), { timeout: 3_000 })
    await settleWrites()
    // Shared starting state, written by this client.
    useModelStore.setState((s) => ({
      comments: [...s.comments, comment('c-shared', id) as any],
      flows: [...s.flows, { ...flow('f-shared', id), steps: [step('s-1', 1)] } as any],
    }))
    useModelStore.getState().updateDiagram(id, {
      objectIds: ['o-a', 'o-b'], connectionIds: ['k-a'], groupIds: ['g-a'],
      layouts: { 'o-a': box(10), 'o-b': box(20) },
    } as any)
    await settleWrites()
    await settleWrites()
    const handle = getActiveDiagramHandle()!
    const doc = () => handle.doc() as any
    // Anti-void: the shared state reached the document.
    expect(Object.keys(doc().comments ?? {})).toEqual(['c-shared'])
    expect([...doc().objectIds]).toEqual(['o-a', 'o-b'])
    expect(doc().layouts['o-a'].position.x).toBe(10)
    return { f, id, handle, doc }
  }

  /** Marie's change lands in the document; this store does not learn it. */
  async function marie(handle: { change: (fn: (doc: any) => void) => void }, fn: (doc: any) => void) {
    handle.change(fn)
    await settle()
  }

  /** An unrelated local edit that takes the full write pass. */
  async function paulRenames(id: string, name = 'Paul renamed') {
    useModelStore.getState().updateDiagram(id, { description: name } as any)
    await settleWrites()
  }

  const objectOf = (id: string, x: number) => ({
    id, type: 'system', name: id, position: { x, y: 0 }, size: { width: 100, height: 50 },
    tagAssignments: {}, tagOrder: [],
  })

  for (const arm of ['ordinary', 'summary'] as Arm[]) {
    it(`R3 [${arm}] his first 3D route of a pair keeps her 2D route of the same pair`, async () => {
      const { id, handle, doc } = await boot(arm)
      // Her 2D route of the pair, which this store never learned.
      await marie(handle, (d) => {
        d.lowerRouting['o-a→o-b'] = { waypoints: [{ x: 1, y: 1 }, { x: 2, y: 2 }] }
      })
      // He routes the same pair in 3D (his store had no entry for it).
      const mine = useModelStore.getState().diagrams.find((d) => d.id === id)!
      useModelStore.getState().updateDiagram(id, {
        lowerRouting: { ...(mine.lowerRouting ?? {}), 'o-a→o-b': { waypoints3d: [{ x: 9, y: 9 }] } },
      } as any)
      await settleWrites()
      expect(doc().lowerRouting['o-a→o-b'].waypoints3d.length).toBe(1)
      expect(doc().lowerRouting['o-a→o-b'].waypoints?.length).toBe(2)
    })

    it(`R2 [${arm}] a colleague's 3D lower routing survives this client's first 3D move (lowerRouting fork of a stale store)`, async () => {
      const { id, handle, doc } = await boot(arm)
      const { seedObjectForEdit } = await import('./bridge')
      seedObjectForEdit(objectOf('o-a', 10) as any)
      seedObjectForEdit(objectOf('o-b', 20) as any)
      // A shared 2D lower route, written by this client.
      useModelStore.getState().updateDiagram(id, {
        lowerRouting: { 'o-a→o-b': { waypoints: [{ x: 1, y: 1 }] } },
      } as any)
      await settleWrites()
      expect(doc().lowerRouting['o-a→o-b']?.waypoints?.length).toBe(1)
      expect(useModelStore.getState().diagrams.find((d) => d.id === id)?.layouts3d).toBeUndefined()
      // Marie forked to 3D first and routed that lower in 3D.
      await marie(handle, (d) => {
        d.layouts3d = { 'o-a': box(500), 'o-b': box(600) }
        d.lowerRouting['o-a→o-b'].waypoints3d = [{ x: 9, y: 9 }, { x: 8, y: 8 }]
      })
      const { useUIStore } = await import('../../stores/uiStore')
      useUIStore.setState({ canvasViewMode: '3d' } as any)
      useModelStore.getState().moveObject('o-a', { x: 42, y: 0 })
      await settleWrites()
      await paulRenames(id)
      useUIStore.setState({ canvasViewMode: '2d' } as any)
      expect(doc().description).toBe('Paul renamed')
      expect(doc().layouts3d['o-b'].position.x).toBe(600)
      // Her 3D routing of the pair; his fork only copied his 2D waypoints.
      expect(doc().lowerRouting['o-a→o-b'].waypoints3d.length).toBe(2)
    })

    it(`R2 [${arm}] a real 3D move to the shape's 2D position is written (not taken for a fork copy)`, async () => {
      const { id, handle, doc } = await boot(arm)
      const { seedObjectForEdit } = await import('./bridge')
      seedObjectForEdit(objectOf('o-a', 10) as any)
      seedObjectForEdit(objectOf('o-b', 20) as any)
      await marie(handle, (d) => {
        d.layouts3d = { 'o-a': box(500), 'o-b': box(600) }
      })
      const { useUIStore } = await import('../../stores/uiStore')
      useUIStore.setState({ canvasViewMode: '3d' } as any)
      // Paul drags o-a in 3D to x = 10 — its 2D position (box(10)).
      useModelStore.getState().moveObject('o-a', { x: 10, y: 0 })
      await settleWrites()
      await paulRenames(id)
      useUIStore.setState({ canvasViewMode: '2d' } as any)
      expect(doc().description).toBe('Paul renamed')
      expect(doc().layouts3d['o-a'].position.x).toBe(10)
    })

    it(`R2 [${arm}] a scene decor picked here over hers is not a mix of the two`, async () => {
      const { id, handle, doc } = await boot(arm)
      expect(useModelStore.getState().diagrams.find((d) => d.id === id)?.sceneDecor).toBeUndefined()
      await marie(handle, (d) => {
        d.sceneDecor = { packId: 'marie-pack', density: 'low', boardStyle: 'plain', seed: 3, props: { tree: 1 } }
      })
      // Paul picks a decor (his store had none): a later, whole choice.
      useModelStore.getState().updateDiagram(id, {
        sceneDecor: { packId: 'paul-pack', density: 'high', boardStyle: 'grid', props: {} },
      } as any)
      await settleWrites()
      const decor = doc().sceneDecor
      expect(decor.packId).toBe('paul-pack')
      // Either his decor whole, or hers whole — never his pack with her seed and props.
      expect({ seed: decor.seed, props: { ...decor.props } }).toEqual({ seed: undefined, props: {} })
    })

    it(`REVIEW [${arm}] a colleague's 3D layout survives this client's first 3D move (fork of a stale store)`, async () => {
      const { id, handle, doc } = await boot(arm)
      const { seedObjectForEdit } = await import('./bridge')
      seedObjectForEdit(objectOf('o-a', 10) as any)
      seedObjectForEdit(objectOf('o-b', 20) as any)
      expect(useModelStore.getState().diagrams.find((d) => d.id === id)?.layouts3d).toBeUndefined()
      // Marie forked to 3D and placed both shapes there.
      await marie(handle, (d) => {
        d.layouts3d = { 'o-a': box(500), 'o-b': box(600) }
      })
      // Paul, on his (stale) store, moves o-a in 3D.
      const { useUIStore } = await import('../../stores/uiStore')
      useUIStore.setState({ canvasViewMode: '3d' } as any)
      useModelStore.getState().moveObject('o-a', { x: 42, y: 0 })
      await settleWrites()
      await paulRenames(id)
      useUIStore.setState({ canvasViewMode: '2d' } as any)
      expect(doc().description).toBe('Paul renamed')
      expect(doc().layouts3d['o-a'].position.x).toBe(42)
      // Marie's 3D position of the shape Paul did not touch.
      expect(doc().layouts3d['o-b'].position.x).toBe(600)
    })

    it(`REVIEW [${arm}] a colleague's lower route survives this client's first lower route (map absent from the stale store)`, async () => {
      const { id, handle, doc } = await boot(arm)
      await marie(handle, (d) => {
        d.lowerRouting['o-a→o-b'] = { waypoints: [{ x: 1, y: 1 }] }
      })
      useModelStore.getState().updateDiagram(id, {
        lowerRouting: { 'o-b→o-a': { waypoints: [{ x: 5, y: 5 }] } },
      } as any)
      await settleWrites()
      expect(doc().lowerRouting['o-b→o-a']?.waypoints?.length).toBe(1)
      expect(doc().lowerRouting['o-a→o-b']?.waypoints?.length).toBe(1)
    })

    it(`GUARD [${arm}] a view field written by the fast path is not written again over her later value`, async () => {
      const { id, handle, doc } = await boot(arm)
      useModelStore.getState().updateDiagram(id, { skinId: 'paul-skin' } as any)
      await settleWrites()
      expect(doc().skinId).toBe('paul-skin')
      await marie(handle, (d) => { d.skinId = 'marie-skin' })
      await paulRenames(id)
      expect(doc().description).toBe('Paul renamed')
      expect(doc().skinId).toBe('marie-skin')
    })

    it(`GUARD [${arm}] a position written by the placement fast path is not written again over her later move`, async () => {
      const { id, handle, doc } = await boot(arm)
      const { seedObjectForEdit } = await import('./bridge')
      seedObjectForEdit(objectOf('o-a', 10) as any)
      useModelStore.getState().moveObject('o-a', { x: 333, y: 0 })
      await settleWrites()
      expect(doc().layouts['o-a'].position.x).toBe(333)
      await marie(handle, (d) => { d.layouts['o-a'].position.x = 777 })
      await paulRenames(id)
      expect(doc().description).toBe('Paul renamed')
      expect(doc().layouts['o-a'].position.x).toBe(777)
    })

    it(`GUARD [${arm}] a lower roll-up id never reaches the document's composition`, async () => {
      const { id, doc } = await boot(arm)
      const mine = useModelStore.getState().diagrams.find((d) => d.id === id)!
      useModelStore.getState().updateDiagram(id, {
        connectionIds: [...mine.connectionIds, 'lower:o-a|o-b', 'k-paul'],
      } as any)
      await settleWrites()
      expect([...doc().connectionIds]).toContain('k-paul')
      expect([...doc().connectionIds]).not.toContain('lower:o-a|o-b')
    })

    it(`GUARD [${arm}] her rename survives this client's unrelated pass`, async () => {
      const { id, handle, doc } = await boot(arm)
      // Summary registry: the document is the name's authority (ordinary: the
      // registry meta is, covered by bridgeOrdinaryReview).
      if (arm !== 'summary') return
      await marie(handle, (d) => { d.name = 'Marie name' })
      await paulRenames(id)
      expect(doc().description).toBe('Paul renamed')
      expect(doc().name).toBe('Marie name')
    })

    it(`GUARD [${arm}] a journaled placement the store never noted is written by the full pass before it is acknowledged`, async () => {
      // The summary fixture boots DEFAULT_WORKSPACE_REF, the key read below.
      if (arm !== 'summary') return
      const { id, doc } = await boot(arm)
      const { pendingPlacementIntents } = await import('./placementIntents')
      const { workspaceRefKey, currentWorkspaceRef } = await import('./workspace')
      const key = workspaceRefKey(currentWorkspaceRef())
      // As a crash-journal hydration leaves it: recorded, reflected in the
      // store only by a projection's overlay (which notes nothing).
      pendingPlacementIntents.record(key, id, '2d', {
        objects: [{ id: 'o-b', position: { x: 444, y: 0 }, size: { width: 100, height: 50 } }],
      })
      expect(pendingPlacementIntents.hasPending(key, id)).toBe(true)
      await paulRenames(id)
      expect(doc().description).toBe('Paul renamed')
      // The full pass acknowledged the record (pending → sent)…
      await vi.waitFor(() => expect(pendingPlacementIntents.hasPending(key, id)).toBe(false), { timeout: 3_000 })
      // …so the document must hold it.
      expect(doc().layouts['o-b'].position.x).toBe(444)
    })

    it(`REVIEW [${arm}] a drag then a delete of the same object in one write window leaves no layout key`, async () => {
      const { id, doc } = await boot(arm)
      const { seedObjectForEdit } = await import('./bridge')
      seedObjectForEdit(objectOf('o-a', 10) as any)
      useModelStore.getState().moveObject('o-a', { x: 333, y: 0 })
      useModelStore.getState().deleteObject('o-a')
      await settleWrites()
      await settleWrites()
      expect([...doc().objectIds]).not.toContain('o-a')
      // The deleted shape's position stays out of the document (deleteObject
      // drops the layout key: a stale key resurrects the old position when
      // the id comes back) and out of this store.
      expect(doc().layouts['o-a']).toBeUndefined()
      expect(useModelStore.getState().diagrams.find((d) => d.id === id)?.layouts?.['o-a']).toBeUndefined()
    })
  }

  // The record's lifetime lines.
  it('GUARD [ordinary] a closed diagram\'s record is dropped at the next attach: her later edit survives its open', async () => {
    const { getActiveDiagramHandle } = await import('./bridge')
    await boot('ordinary')
    // dg-other's document, opened once to learn it, then left.
    useModelStore.getState().setCurrentDiagram('dg-other')
    await vi.waitFor(() => expect(getActiveDiagramHandle()?.doc()).toBeTruthy(), { timeout: 3_000 })
    await settleWrites()
    const other = getActiveDiagramHandle()!
    useModelStore.getState().setCurrentDiagram('dg-open')
    await vi.waitFor(() => expect(getActiveDiagramHandle()).not.toBe(other), { timeout: 3_000 })
    await settleWrites()
    // Paul edits it from the list (closed: step 3 never writes it); Marie
    // edits the same field in its document afterwards.
    useModelStore.getState().updateDiagram('dg-other', { skinId: 'paul-closed' } as any)
    await settleWrites()
    other.change((d: any) => { d.skinId = 'marie-later' })
    await settle()
    useModelStore.getState().setCurrentDiagram('dg-other')
    await vi.waitFor(() => expect(getActiveDiagramHandle()).toBe(other), { timeout: 3_000 })
    await settleWrites()
    await paulRenames('dg-other')
    expect((other.doc() as any).description).toBe('Paul renamed')
    expect((other.doc() as any).skinId).toBe('marie-later')
  })

  it('GUARD [ordinary] a deleted diagram\'s record is forgotten, and stopBridge resets every record', async () => {
    const { __localDocEditsSizeForTest, stopBridge } = await import('./bridge')
    await boot('ordinary')
    useModelStore.getState().updateDiagram('dg-other', { skinId: 'x' } as any)
    expect(__localDocEditsSizeForTest()).toBe(1)
    useModelStore.getState().deleteDiagram('dg-other')
    expect(__localDocEditsSizeForTest()).toBe(0)
    useModelStore.getState().updateDiagram('dg-open', { skinId: 'y' } as any)
    expect(__localDocEditsSizeForTest()).toBe(1)
    stopBridge()
    expect(__localDocEditsSizeForTest()).toBe(0)
  })

  for (const arm of ARMS) {
    it(`[${arm}] a colleague's comment and flow survive this client's pass`, async () => {
      const { id, handle, doc } = await boot(arm)
      await marie(handle, (d) => {
        d.comments['c-marie'] = comment('c-marie', id)
        d.flows['f-marie'] = flow('f-marie', id)
      })
      // The store learns it only where it is a live projection (classic).
      expect(useModelStore.getState().comments.map((c) => c.id).sort())
        .toEqual(arm === 'classic' ? ['c-marie', 'c-shared'] : ['c-shared'])
      await paulRenames(id)
      expect(doc().description).toBe('Paul renamed')
      expect(Object.keys(doc().comments).sort()).toEqual(['c-marie', 'c-shared'])
      expect(Object.keys(doc().flows).sort()).toEqual(['f-marie', 'f-shared'])
    })

    it(`[${arm}] a colleague's layout move and new layout survive this client's pass`, async () => {
      const { id, handle, doc } = await boot(arm)
      await marie(handle, (d) => {
        d.layouts['o-a'].position.x = 999
        d.layouts['o-m'] = box(77)
        d.layouts3d = d.layouts3d ?? {}
        d.lowerRouting['o-a→o-b'] = { waypoints: [{ x: 1, y: 1 }] }
      })
      await paulRenames(id)
      expect(doc().description).toBe('Paul renamed')
      expect(doc().layouts['o-a'].position.x).toBe(999)
      expect(doc().layouts['o-m']?.position.x).toBe(77)
      expect(doc().lowerRouting['o-a→o-b']?.waypoints?.length).toBe(1)
    })

    it(`[${arm}] a colleague's view settings survive this client's full and view-only passes`, async () => {
      const { id, handle, doc } = await boot(arm)
      await marie(handle, (d) => {
        d.skinId = 'marie-skin'
        d.connectionHighlightStyle = 'glow'
        d.domainId = 'dom-marie'
        d.sceneDecor = { packId: 'marie-pack', density: 'low', boardStyle: 'plain', seed: 3, props: {} }
      })
      await paulRenames(id)
      expect(doc().description).toBe('Paul renamed')
      // A view-only edit of ANOTHER view field (the targeted fast path).
      useModelStore.getState().updateDiagram(id, { defaultConnectionShape: 'straight' } as any)
      await settleWrites()
      expect(doc().defaultConnectionShape).toBe('straight')
      expect(doc().skinId).toBe('marie-skin')
      expect(doc().connectionHighlightStyle).toBe('glow')
      expect(doc().domainId).toBe('dom-marie')
      expect(doc().sceneDecor?.packId).toBe('marie-pack')
    })

    it(`[${arm}] a colleague's reply, resolve and flow step survive this client's own edits of the same comment and flow`, async () => {
      const { handle, doc } = await boot(arm)
      await marie(handle, (d) => {
        d.comments['c-shared'].replies.push(reply('r-marie'))
        d.comments['c-shared'].resolved = true
        d.flows['f-shared'].steps.push(step('s-marie', 2))
      })
      useModelStore.getState().addReply('c-shared', 'Paul reply')
      useModelStore.getState().updateComment('c-shared', { text: 'Paul text' })
      useModelStore.getState().addFlowStep('f-shared', { type: 'information', title: 'Paul step' } as any)
      await settleWrites()
      const c = doc().comments['c-shared']
      expect(c.text).toBe('Paul text')
      expect(c.resolved).toBe(true)
      expect(c.replies.map((r: any) => r.id)).toContain('r-marie')
      expect(c.replies.length).toBe(2)
      const steps = doc().flows['f-shared'].steps.map((s: any) => s.title)
      expect(steps).toContain('s-marie')
      expect(steps).toContain('Paul step')
    })

    it(`[${arm}] case 2: concurrent additions and removals of the same composition lists both survive, in the document`, async () => {
      const { id, handle, doc } = await boot(arm)
      await marie(handle, (d) => {
        d.objectIds.push('o-marie')
        d.groupIds.push('g-marie')
        d.connectionIds.splice(0, 1)
      })
      // Paul, on the lists his store holds (stale under boot-from-server,
      // live in classic): adds one object, removes o-a, adds a connection.
      const mine = useModelStore.getState().diagrams.find((d) => d.id === id)!
      useModelStore.getState().updateDiagram(id, {
        objectIds: [...mine.objectIds.filter((o) => o !== 'o-a'), 'o-paul'],
        connectionIds: [...mine.connectionIds, 'k-paul'],
        groupIds: [...mine.groupIds, 'g-paul'],
      } as any)
      await settleWrites()
      await settleWrites()
      expect([...doc().objectIds].sort()).toEqual(['o-b', 'o-marie', 'o-paul'])
      expect([...doc().connectionIds].sort()).toEqual(['k-paul'])
      expect([...doc().groupIds].sort()).toEqual(['g-a', 'g-marie', 'g-paul'])
    })
  }

  it('[ordinary] case 2: concurrent composition edits both survive in the registry meta', async () => {
    const { f, id, handle } = await boot('ordinary')
    const meta = () => (f.registryBase as any).doc()?.diagrams[id]
    expect([...meta().objectIds]).toEqual(['o-a', 'o-b'])
    // Her pass writes both carriers.
    await marie(handle, (d) => { d.objectIds.push('o-marie') })
    ;(f.registryBase as any).change((s: any) => { s.diagrams[id].objectIds.push('o-marie') })
    await settle()
    useModelStore.getState().updateDiagram(id, { objectIds: ['o-b', 'o-paul'] } as any)
    await settleWrites()
    await settleWrites()
    expect([...meta().objectIds].sort()).toEqual(['o-b', 'o-marie', 'o-paul'])
  })

  it('[ordinary] case 2: a colleague\'s scope override survives this client\'s own scope edit in the registry meta', async () => {
    const { f, id, handle } = await boot('ordinary')
    const meta = () => (f.registryBase as any).doc()?.diagrams[id]
    await marie(handle, (d) => {
      if (!d.objectScopes) d.objectScopes = {}
      d.objectScopes['o-b'] = 'external'
    })
    ;(f.registryBase as any).change((s: any) => {
      if (!s.diagrams[id].objectScopes) s.diagrams[id].objectScopes = {}
      s.diagrams[id].objectScopes['o-b'] = 'external'
    })
    await settle()
    useModelStore.getState().updateDiagram(id, { objectScopes: { 'o-a': 'internal' } } as any)
    await settleWrites()
    await settleWrites()
    expect({ ...(meta().objectScopes ?? {}) }).toEqual({ 'o-a': 'internal', 'o-b': 'external' })
  })

  // ── the atomic-struct and step-order work: atomic structs and the step order key ──
  //
  // "Concurrent" cases fork the open document for Marie (her own actor), let
  // this client write, then merge her fork in: neither writer saw the other.
  // Marie's step-order writes are what her client writes under the step order rule (the
  // order keys `planStepMove` gives, one field per step); her other edits
  // are plain field writes, as any client's.

  const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T
  const MARIE_ACTOR = 'ab'.repeat(16)
  function fork(handle: { doc: () => unknown }) {
    return A.clone(handle.doc() as A.Doc<any>, { actor: MARIE_ACTOR as A.ActorId })
  }
  async function mergeInto(handle: { update: (fn: (d: A.Doc<any>) => A.Doc<any>) => void }, theirs: A.Doc<any>) {
    handle.update((d) => A.merge(d, theirs))
    await settle()
  }
  /** Her client's step-order move in `flowId`: the keys planned from her copy. */
  function marieMove(d: any, flowId: string, moved: string[], after: string | null) {
    const steps = d.flows[flowId].steps
    const plan = planStepMove(plain(steps), moved, after)
    for (const s of steps) {
      if (plan.orderKeys.has(s.id)) s.orderKey = plan.orderKeys.get(s.id)
      if (plan.implicitKeys.has(s.id)) s.implicitKey = plan.implicitKeys.get(s.id)
    }
  }
  const orderOf = (doc: any, flowId = 'f-shared') => orderedFlowSteps(plain(doc.flows[flowId].steps) as any[]).map((s: any) => s.id)
  const decorBase = { packId: 'base-pack', density: 'medium', boardStyle: 'plain', seed: 1, props: { tree: { skip: true } } }

  async function seedSteps(id: string, doc: () => any, steps: any[]) {
    useModelStore.getState().updateFlow('f-shared', { steps } as any)
    await settleWrites()
    expect(doc().flows['f-shared'].steps.map((s: any) => s.id)).toEqual(steps.map((s) => s.id))
    void id
  }

  for (const arm of ['ordinary', 'summary'] as Arm[]) {
    it(`atomic struct [${arm}] a decor picked here after her edit of the same decor is written whole (no mix of his pack with her density/seed)`, async () => {
      const { id, handle, doc } = await boot(arm)
      useModelStore.getState().updateDiagram(id, { sceneDecor: decorBase } as any)
      await settleWrites()
      expect(doc().sceneDecor.packId).toBe('base-pack')
      await marie(handle, (d) => {
        d.sceneDecor.density = 'dense'
        d.sceneDecor.seed = 42
      })
      useModelStore.getState().updateDiagram(id, { sceneDecor: { ...decorBase, packId: 'paul-pack' } } as any)
      await settleWrites()
      expect(plain(doc().sceneDecor)).toEqual({ ...decorBase, packId: 'paul-pack' })
    })

    it(`atomic struct [${arm}] concurrent decor picks end as ONE writer's whole value on both replicas`, async () => {
      const { id, handle, doc } = await boot(arm)
      useModelStore.getState().updateDiagram(id, { sceneDecor: decorBase } as any)
      await settleWrites()
      let hers = A.change(fork(handle), (d: any) => {
        d.sceneDecor.density = 'dense'
        d.sceneDecor.seed = 42
      })
      useModelStore.getState().updateDiagram(id, { sceneDecor: { ...decorBase, packId: 'paul-pack' } } as any)
      await settleWrites()
      await mergeInto(handle as any, hers)
      hers = A.merge(hers, handle.doc() as any)
      const paulWhole = { ...decorBase, packId: 'paul-pack' }
      const marieWhole = { ...decorBase, density: 'dense', seed: 42 }
      const result = plain(doc().sceneDecor)
      expect([paulWhole, marieWhole]).toContainEqual(result)
      expect(plain((hers as any).sceneDecor)).toEqual(result)
    })

    it(`atomic struct [${arm}] a layout box written by a non-placement path after her move is written whole (no x from one, y from the other)`, async () => {
      const { id, handle, doc } = await boot(arm)
      await marie(handle, (d) => { d.layouts['o-a'].position.y = 55 })
      const mine = useModelStore.getState().diagrams.find((d) => d.id === id)!
      useModelStore.getState().updateDiagram(id, {
        layouts: { ...mine.layouts, 'o-a': { position: { x: 20, y: 0 }, size: { width: 100, height: 50 } } },
      } as any)
      await settleWrites()
      expect(plain(doc().layouts['o-a'])).toEqual({ position: { x: 20, y: 0 }, size: { width: 100, height: 50 } })
    })

    it(`atomic struct [${arm}] concurrent box edits end as ONE writer's whole box on both replicas`, async () => {
      const { id, handle, doc } = await boot(arm)
      let hers = A.change(fork(handle), (d: any) => { d.layouts['o-a'].position.y = 55 })
      const mine = useModelStore.getState().diagrams.find((d) => d.id === id)!
      useModelStore.getState().updateDiagram(id, {
        layouts: { ...mine.layouts, 'o-a': { position: { x: 20, y: 0 }, size: { width: 100, height: 50 } } },
      } as any)
      await settleWrites()
      await mergeInto(handle as any, hers)
      hers = A.merge(hers, handle.doc() as any)
      const result = plain(doc().layouts['o-a'])
      expect([
        { position: { x: 20, y: 0 }, size: { width: 100, height: 50 } },
        { position: { x: 10, y: 55 }, size: { width: 100, height: 50 } },
      ]).toContainEqual(result)
      expect(plain((hers as any).layouts['o-a'])).toEqual(result)
    })

    it(`step order [${arm}] her concurrent edit of the steps he reorders is never lost, and his order holds`, async () => {
      const { id, handle, doc } = await boot(arm)
      await seedSteps(id, doc, [step('s-1', 1), step('s-2', 2), step('s-3', 3)])
      const hers = A.change(fork(handle), (d: any) => {
        for (const s of d.flows['f-shared'].steps) s.title = `marie-${s.id}`
      })
      useModelStore.getState().moveFlowSteps('f-shared', ['s-3'], null)
      await settleWrites()
      await mergeInto(handle as any, hers)
      const steps = plain(doc().flows['f-shared'].steps) as any[]
      expect(steps.map((s) => s.id).sort()).toEqual(['s-1', 's-2', 's-3'])
      for (const s of steps) expect(s.title).toBe(`marie-${s.id}`)
      expect(orderOf(doc())).toEqual(['s-3', 's-1', 's-2'])
    })

    it(`step order [${arm}] concurrent inserts at the same place converge: both between the same neighbours, one deterministic order on both replicas`, async () => {
      const { id, handle, doc } = await boot(arm)
      await seedSteps(id, doc, [step('s-1', 1), step('s-2', 2)])
      let hers = A.change(fork(handle), (d: any) => {
        d.flows['f-shared'].steps.push(step('m-ins', 3))
        marieMove(d, 'f-shared', ['m-ins'], 's-1')
      })
      // His client's insert-after (FlowPanel.handleAddStep): add, then place.
      const paulStep = useModelStore.getState().addFlowStep('f-shared', { type: 'information', title: 'p-ins' } as any)
      useModelStore.getState().moveFlowSteps('f-shared', [paulStep], 's-1')
      await settleWrites()
      await mergeInto(handle as any, hers)
      hers = A.merge(hers, handle.doc() as any)
      const order = orderOf(doc())
      expect([...order].sort()).toEqual([paulStep, 'm-ins', 's-1', 's-2'].sort())
      expect(order[0]).toBe('s-1')
      expect(order[3]).toBe('s-2')
      expect(orderOf(hers)).toEqual(order)
    })

    it(`step order [${arm}] a legacy (list-ordered) flow migrated by two clients at once: no step lost or doubled, her edit kept, one order on both replicas`, async () => {
      const { id, handle, doc } = await boot(arm)
      await seedSteps(id, doc, [step('s-1', 1), step('s-2', 2), step('s-3', 3), step('s-4', 4)])
      // Legacy: no step carries an order key; reads in list order.
      expect(doc().flows['f-shared'].steps.some((s: any) => s.orderKey !== undefined)).toBe(false)
      expect(orderOf(doc())).toEqual(['s-1', 's-2', 's-3', 's-4'])
      let hers = A.change(fork(handle), (d: any) => {
        marieMove(d, 'f-shared', ['s-4'], 's-2')
        for (const s of d.flows['f-shared'].steps) if (s.id === 's-4') s.title = 'marie-s-4'
      })
      useModelStore.getState().moveFlowSteps('f-shared', ['s-4'], null)
      await settleWrites()
      await mergeInto(handle as any, hers)
      hers = A.merge(hers, handle.doc() as any)
      const steps = plain(doc().flows['f-shared'].steps) as any[]
      expect(steps.map((s) => s.id).sort()).toEqual(['s-1', 's-2', 's-3', 's-4'])
      expect(steps.find((s) => s.id === 's-4').title).toBe('marie-s-4')
      const order = orderOf(doc())
      expect([['s-4', 's-1', 's-2', 's-3'], ['s-1', 's-2', 's-4', 's-3']]).toContainEqual(order)
      expect(orderOf(hers)).toEqual(order)
      // The steps neither writer moved got the same implicit key (their index's) from both, and no move key.
      expect(steps.find((s) => s.id === 's-1').implicitKey).toBe('a0')
      expect(steps.find((s) => s.id === 's-2').implicitKey).toBe('a1')
      expect(steps.find((s) => s.id === 's-1').orderKey).toBeUndefined()
    })

    for (const actor of ['00'.repeat(16), 'ff'.repeat(16)]) {
      it(`step order [${arm}] concurrent FIRST moves of different steps of a legacy flow both hold (her actor ${actor.slice(0, 2)}…)`, async () => {
        const { id, handle, doc } = await boot(arm)
        await seedSteps(id, doc, [step('s-1', 1), step('s-2', 2), step('s-3', 3), step('s-4', 4)])
        let hers = A.change(A.clone(handle.doc() as A.Doc<any>, { actor: actor as A.ActorId }), (d: any) => {
          marieMove(d, 'f-shared', ['s-1'], 's-4')
        })
        useModelStore.getState().moveFlowSteps('f-shared', ['s-4'], null)
        await settleWrites()
        await mergeInto(handle as any, hers)
        hers = A.merge(hers, handle.doc() as any)
        const order = orderOf(doc())
        expect(order[0]).toBe('s-4')
        expect(order.at(-1)).toBe('s-1')
        expect(orderOf(hers)).toEqual(order)
      })
    }

    it(`step order [${arm}] his first reorder from a stale store does not bring back a step she deleted that he did not move`, async () => {
      const { id, handle, doc } = await boot(arm)
      await seedSteps(id, doc, [step('s-1', 1), step('s-2', 2), step('s-3', 3)])
      await marie(handle, (d) => {
        const list = d.flows['f-shared'].steps
        list.splice(list.findIndex((s: any) => s.id === 's-2'), 1)
      })
      useModelStore.getState().moveFlowSteps('f-shared', ['s-3'], null)
      await settleWrites()
      expect(doc().flows['f-shared'].steps.map((s: any) => s.id).sort()).toEqual(['s-1', 's-3'])
      expect(orderOf(doc())).toEqual(['s-3', 's-1'])
    })

    it(`step order [${arm}] a keyless step a colleague appended to a keyed flow reads last and keeps its place when he deletes another`, async () => {
      const { id, handle, doc } = await boot(arm)
      await seedSteps(id, doc, [step('s-1', 1), step('s-2', 2), step('s-3', 3)])
      useModelStore.getState().moveFlowSteps('f-shared', ['s-3'], null)
      await settleWrites()
      // Her client (an older build, or one that had not seen the reorder) appends without a key.
      await marie(handle, (d) => { d.flows['f-shared'].steps.push(step('s-4', 4)) })
      expect(orderOf(doc())).toEqual(['s-3', 's-1', 's-2', 's-4'])
      useModelStore.getState().deleteFlowStep('f-shared', 's-2')
      await settleWrites()
      expect(orderOf(doc())).toEqual(['s-3', 's-1', 's-4'])
    })

    for (const paulDoes of ['retitles s-1', 'deletes s-2'] as const) {
      it(`step order [${arm}] he ${paulDoes} from a stale store: her move of the keyless step holds`, async () => {
        const { id, handle, doc } = await boot(arm)
        // A mixed flow: keyed s-1, s-2 and a keyless x (appended by a client that had not seen the first reorder).
        await seedSteps(id, doc, [{ ...step('s-1', 1), orderKey: 'a0' }, { ...step('s-2', 2), orderKey: 'a1' }, step('x', 3)])
        expect(orderOf(doc())).toEqual(['s-1', 's-2', 'x'])
        // She moves x first; his store (boot-from-server) does not learn it.
        await marie(handle, (d) => {
          for (const s of d.flows['f-shared'].steps) if (s.id === 'x') s.orderKey = 'Zz'
        })
        if (paulDoes === 'retitles s-1') useModelStore.getState().updateFlowStep('f-shared', 's-1', { title: 'paul' } as any)
        else useModelStore.getState().deleteFlowStep('f-shared', 's-2')
        await settleWrites()
        expect(orderOf(doc())[0]).toBe('x')
      })
    }

    it(`step order [${arm}] his first reorder from a stale store keeps her earlier move of a step he only migrates`, async () => {
      const { id, handle, doc } = await boot(arm)
      await seedSteps(id, doc, [step('s-1', 1), step('s-2', 2), step('s-3', 3)])
      // Her client migrated the flow and moved s-3 first; his store never learned it.
      await marie(handle, (d) => marieMove(d, 'f-shared', ['s-3'], null))
      expect(orderOf(doc())).toEqual(['s-3', 's-1', 's-2'])
      // He moves s-1 last (s-2 and s-3 only migrated by his write).
      useModelStore.getState().moveFlowSteps('f-shared', ['s-1'], 's-3')
      await settleWrites()
      const order = orderOf(doc())
      expect(order.at(-1)).toBe('s-1')
      expect(order.indexOf('s-3')).toBeLessThan(order.indexOf('s-2'))
    })

    it(`step order [${arm}] dragging s-2 in a keyed flow does not rewrite s-3's key over her unseen move of s-3`, async () => {
      const { id, handle, doc } = await boot(arm)
      await seedSteps(id, doc, [{ ...step('s-1', 1), orderKey: 'a0' }, { ...step('s-2', 2), orderKey: 'a1' }, { ...step('s-3', 3), orderKey: 'a2' }])
      await marie(handle, (d) => {
        for (const s of d.flows['f-shared'].steps) if (s.id === 's-3') s.orderKey = 'Zz'
      })
      useModelStore.getState().moveFlowSteps('f-shared', ['s-2'], 's-3')
      await settleWrites()
      const order = orderOf(doc())
      expect(order[0]).toBe('s-3')
      expect(order.at(-1)).toBe('s-2')
    })

    it(`step order [${arm}] the step he drags (stale store) is moved, not migrated: his later move wins over her earlier one`, async () => {
      const { id, handle, doc } = await boot(arm)
      await seedSteps(id, doc, [step('s-1', 1), step('s-2', 2), step('s-3', 3)])
      await marie(handle, (d) => marieMove(d, 'f-shared', ['s-2'], null))
      expect(orderOf(doc())).toEqual(['s-2', 's-1', 's-3'])
      useModelStore.getState().moveFlowSteps('f-shared', ['s-2'], 's-3')
      await settleWrites()
      expect(orderOf(doc()).at(-1)).toBe('s-2')
    })

    it(`step order [${arm}] an undo that removes a migration key never deletes the document's key`, async () => {
      const { id, handle, doc } = await boot(arm)
      await seedSteps(id, doc, [step('s-1', 1), step('s-2', 2), step('s-3', 3)])
      useModelStore.getState().moveFlowSteps('f-shared', ['s-3'], null)
      await settleWrites()
      await marie(handle, (d) => { for (const s of d.flows['f-shared'].steps) if (s.id === 's-1') s.orderKey = 'b00' })
      // As an undo writes the previous state back: the store's keys removed.
      useModelStore.setState((s) => ({
        flows: s.flows.map((f) => f.id === 'f-shared'
          ? { ...f, steps: f.steps.map(({ orderKey: _k, ...st }) => st as any) }
          : f),
      }))
      await settleWrites()
      const steps = plain(doc().flows['f-shared'].steps) as any[]
      expect(steps.find((s) => s.id === 's-1').orderKey).toBe('b00')
    })

    it(`step order [${arm}] legacy steps read and keep reading in list order until the first reorder (no write storm)`, async () => {
      const { id, doc } = await boot(arm)
      await seedSteps(id, doc, [step('s-1', 1), step('s-2', 2)])
      useModelStore.getState().addFlowStep('f-shared', { type: 'information', title: 'appended' } as any)
      useModelStore.getState().updateFlowStep('f-shared', 's-1', { title: 'renamed' } as any)
      await settleWrites()
      const steps = plain(doc().flows['f-shared'].steps) as any[]
      expect(steps.some((s) => s.orderKey !== undefined)).toBe(false)
      expect(orderOf(doc())[2]).toBe(steps[2].id)
    })
  }
})
