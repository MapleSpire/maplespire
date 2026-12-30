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
 * Boot-from-server on an ORDINARY workspace (`bfsActive ∧ ¬registrySummaryOnly`,
 * the VITE flag on a classic landscape): the doc-url index is rebuilt only at
 * boot (`rebuildRegistryIndex`; `projectAll` returns early under bfs). A
 * diagram a colleague adds afterwards reaches the store with a registry meta
 * that names its document, and no index entry.
 *
 * Found by the reviewer lens on the 2026-10-21 doc-url fix: `ensureDiagramDoc`
 * then minted an EMPTY document for it, and the registry reconcile —
 * `docUrlById.get(id) ?? existing.docUrl` — repointed the colleague's meta at
 * that stub once it was durable. The colleague's positions were gone for
 * everyone.
 *
 * Harness: the bridgeSummaryDelete.test.ts fixture with `summaryOnly: false`.
 */

// @vitest-environment jsdom

/* eslint-disable @typescript-eslint/no-explicit-any */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as repoModule from './repo'
import { repo } from './repo'
import { OVERLAY_WRITE_HEAD_VERSION } from './overlayWriteHead'
import type { DiagramDoc, ModelMeta, RegistryShard, RootDoc } from './types'
import { useModelStore } from '../../stores/modelStore'
import { useAutomergeStatus } from '../../stores/automergeStatusStore'

vi.mock('../modelQuery/kvStore', () => ({
  workspaceKvStore: () => ({
    get: async (key: string) => mocks.kv.get(key),
    set: async () => undefined,
    del: async () => undefined,
    update: async () => undefined,
  }),
}))

const mocks = vi.hoisted(() => ({
  kv: new Map<string, unknown>(),
  fetchDiagramListPage: vi.fn(),
  fetchDiagramMeta: vi.fn(),
  fetchDiagramRender: vi.fn(),
  subscribe: vi.fn((listener: (event: { generation: number }) => void) => {
    void listener
    return () => undefined
  }),
}))
vi.mock('../modelQuery/diagrams', async (importOriginal) => ({
  ...await importOriginal<typeof import('../modelQuery/diagrams')>(),
  fetchDiagramListPage: mocks.fetchDiagramListPage,
}))
vi.mock('../modelQuery/diagramMeta', async (importOriginal) => ({
  ...await importOriginal<typeof import('../modelQuery/diagramMeta')>(),
  fetchDiagramMeta: mocks.fetchDiagramMeta,
}))
vi.mock('../modelQuery/workspaceInvalidation', async (importOriginal) => ({
  ...await importOriginal<typeof import('../modelQuery/workspaceInvalidation')>(),
  subscribeCurrentWorkspaceInvalidations: mocks.subscribe,
}))
vi.mock('../modelQuery/diagramRender', async (importOriginal) => ({
  ...await importOriginal<typeof import('../modelQuery/diagramRender')>(),
  fetchDiagramRender: mocks.fetchDiagramRender,
}))

/** The write scheduler's `normal` trailing edge is 150 ms of REAL time. */
async function settleWrites(): Promise<void> {
  for (const ms of [300, 0, 0, 100, 0, 0]) await new Promise((resolve) => setTimeout(resolve, ms))
}

function ordinaryFixture(rootFields: Partial<RootDoc> = {}) {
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
  const registry = repo.create<RegistryShard>({ diagrams: {} } as RegistryShard)
  const root = repo.create<RootDoc>({
    modelUrl: '',
    modelMetaUrl: meta.url,
    shardUrls: [registry.url],
    ...rootFields,
  } as unknown as RootDoc)
  vi.spyOn(repoModule, 'getRootHandle').mockResolvedValue(root)
  vi.spyOn(repoModule, 'findModelMetaHandle').mockResolvedValue(meta)
  vi.spyOn(repoModule, 'getRegistryShardHandles').mockResolvedValue([registry] as any)
  vi.spyOn(repoModule, 'getModelShardHandles').mockResolvedValue([] as any)
  return { registry }
}

describe('a colleague\'s diagram under boot-from-server keeps its document', () => {
  beforeEach(async () => {
    const { __resetBootCachedRootFallbackForTest } = await import('./bridge')
    __resetBootCachedRootFallbackForTest()
    localStorage.clear()
    mocks.kv.clear()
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
  })

  async function publishAfterBoot(secondX = 0, versionId = 'current') {
    localStorage.setItem('maplespire:bootFromServer', 'true')
    const { registry } = ordinaryFixture()
    const { startBridge, isRegistrySummaryOnlyActive, isBootFromServerActive } = await import('./bridge')
    await startBridge({ landscapeId: 'ordinary-bfs-import', versionId })
    expect(isBootFromServerActive()).toBe(true)
    expect(isRegistrySummaryOnlyActive()).toBe(false)

    const view = {
      name: 'Storefront', type: 'container' as const,
      objectIds: ['web', 'api'], connectionIds: [], groupIds: ['boundary'],
    }
    const layouts = {
      web: { position: { x: 80, y: 90 }, size: { width: 150, height: 100 } },
      api: { position: { x: 80, y: 310 }, size: { width: 150, height: 100 } },
      boundary: { position: { x: 40, y: 30 }, size: { width: 230, height: 420 } },
    }
    const imported = repo.create<DiagramDoc>({ ...view, layouts, comments: {}, flows: {}, checkpoints: [] })
    registry.change((shard) => {
      shard.diagrams.entry = { ...view, id: 'entry', docUrl: imported.url }
    })
    mocks.fetchDiagramRender.mockResolvedValue({
      projectionGeneration: 1,
      objects: view.objectIds.map((id) => ({ id, name: id, position: { x: id === 'api' ? secondX : 0, y: 0 } })),
      groups: [], connections: [],
    })
    return { imported, view, layouts }
  }

  it('opens a server import published after boot with its original placements on the first visit', async () => {
    const { getActiveDiagramHandle } = await import('./bridge')
    const { imported, view, layouts } = await publishAfterBoot()
    // Navigate without a local edit or a reboot that could populate the URL index.
    const paints: unknown[] = []
    const unsubscribe = useAutomergeStatus.subscribe((status, previous) => {
      if (status.visualReady && !previous.visualReady) {
        paints.push({ layouts: useModelStore.getState().getCurrentDiagram()?.layouts, editing: status.editReady })
      }
    })
    try {
      useModelStore.getState().setCurrentDiagram('entry')
      await vi.waitFor(() => expect(useModelStore.getState().getCurrentDiagram()?.objectIds).toEqual(view.objectIds))
      await vi.waitFor(() => expect(useAutomergeStatus.getState().editReady).toBe(true))
    } finally {
      unsubscribe()
    }
    expect(paints).toEqual([{ layouts, editing: false }])
    expect(getActiveDiagramHandle()?.url).toBe(imported.url)
    expect(useModelStore.getState().getCurrentDiagram()?.layouts).toEqual(layouts)
    expect(mocks.fetchDiagramMeta).not.toHaveBeenCalled()
  })

  it('still paints usable model coordinates while the layout document is pending', async () => {
    const { imported } = await publishAfterBoot(400)
    let resume!: () => void
    const gate = new Promise<void>((resolve) => { resume = resolve })
    vi.spyOn(repoModule, 'findDiagramHandle').mockImplementationOnce(async () => {
      await gate
      return imported
    })
    try {
      useModelStore.getState().setCurrentDiagram('entry')
      await vi.waitFor(() => expect(useAutomergeStatus.getState().visualReady).toBe(true))
      expect(useAutomergeStatus.getState().editReady).toBe(false)
      expect(useModelStore.getState().objects.find((o) => o.id === 'api')?.position.x).toBe(400)
    } finally {
      resume()
    }
    await vi.waitFor(() => expect(useAutomergeStatus.getState().editReady).toBe(true))
  })

  it('discards a late import document after switching versions with the same diagram id', async () => {
    const { getActiveDiagramHandle, stopBridge } = await import('./bridge')
    const first = await publishAfterBoot()
    let release!: () => void
    const pending = new Promise<void>((resolve) => { release = resolve })
    const find = vi.spyOn(repoModule, 'findDiagramHandle').mockImplementationOnce(async () => {
      await pending
      return first.imported
    })
    useModelStore.getState().setCurrentDiagram('entry')
    await vi.waitFor(() => expect(useModelStore.getState().objects).toHaveLength(2))
    expect(find).toHaveBeenCalledWith(first.imported.url)
    expect(useAutomergeStatus.getState().visualReady).toBe(false)
    stopBridge()
    useModelStore.setState({ currentDiagramId: null, diagrams: [], objects: [] })
    const second = await publishAfterBoot(0, 'draft')
    useModelStore.getState().setCurrentDiagram('entry')
    await vi.waitFor(() => expect(useAutomergeStatus.getState().editReady).toBe(true))
    expect(getActiveDiagramHandle()?.url).toBe(second.imported.url)
    release()
    // Let the first open resume past its suspended read.
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(getActiveDiagramHandle()?.url).toBe(second.imported.url)
  })

  it('does not reveal the placeholder on a second visit when the first read fails late', async () => {
    const { imported } = await publishAfterBoot()
    let failFirst!: (error: Error) => void
    let finishSecond!: () => void
    const find = vi.spyOn(repoModule, 'findDiagramHandle')
      .mockImplementationOnce(() => new Promise((_, reject) => { failFirst = reject }))
      .mockImplementationOnce(() => new Promise((resolve) => { finishSecond = () => resolve(imported) }))
    const store = useModelStore.getState()
    store.setCurrentDiagram('entry')
    await vi.waitFor(() => expect(useModelStore.getState().objects).toHaveLength(2))
    store.setCurrentDiagram('other')
    store.setCurrentDiagram('entry')
    await vi.waitFor(() => expect(find).toHaveBeenCalledTimes(2))
    failFirst(new Error('first visit refused'))
    await vi.waitFor(() => expect(console.error).toHaveBeenCalledWith('switch diagram failed', expect.any(Error)))
    expect(useAutomergeStatus.getState().visualReady).toBe(false)
    finishSecond()
    await vi.waitFor(() => expect(useAutomergeStatus.getState().editReady).toBe(true))
  })

  it('falls back to the read-only render if the placement document cannot be opened', async () => {
    const { imported } = await publishAfterBoot()
    const find = vi.spyOn(repoModule, 'findDiagramHandle').mockRejectedValueOnce(new Error('unavailable'))
    useModelStore.getState().setCurrentDiagram('entry')
    await vi.waitFor(() => expect(useAutomergeStatus.getState().visualReady).toBe(true))
    expect(find).toHaveBeenCalledWith(imported.url)
    expect(useModelStore.getState().objects).toHaveLength(2)
    expect(useAutomergeStatus.getState().editReady).toBe(false)
  })

  it('mints no stub for it and never repoints its meta', async () => {
    localStorage.setItem('maplespire:bootFromServer', 'true')
    const { registry } = ordinaryFixture()
    const { startBridge, isRegistrySummaryOnlyActive, isBootFromServerActive } = await import('./bridge')
    await startBridge({ landscapeId: 'ordinary-bfs-colleague', versionId: 'current' })
    // Anti-void: the reachable state really is bfs WITHOUT summary.
    expect(isBootFromServerActive()).toBe(true)
    expect(isRegistrySummaryOnlyActive()).toBe(false)

    // After boot, a colleague publishes a laid-out diagram.
    const colleagueDoc = repo.create<any>({
      name: 'Colleague diagram', type: 'container', objectIds: ['o1'], connectionIds: [], groupIds: [],
      layouts: { o1: { position: { x: 300, y: 400 }, size: { width: 200, height: 100 } } },
      comments: {}, flows: {}, checkpoints: [],
    })
    registry.change((shard: any) => {
      shard.diagrams['dg-colleague'] = {
        id: 'dg-colleague', name: 'Colleague diagram', type: 'container', docUrl: colleagueDoc.url,
        objectIds: ['o1'], connectionIds: [], groupIds: [],
      }
    })
    const minted: string[] = []
    const create = repoModule.createDiagramHandle
    vi.spyOn(repoModule, 'createDiagramHandle').mockImplementation((initial: any) => {
      minted.push(initial.name)
      return create(initial)
    })

    // It reaches the store as a stub (no layouts), and an ordinary edit flushes.
    useModelStore.setState({
      diagrams: [{
        id: 'dg-colleague', name: 'Colleague diagram', type: 'container',
        objectIds: ['o1'], connectionIds: [], groupIds: [], layouts: {},
      } as any],
    })
    await settleWrites()
    useModelStore.getState().updateDiagram('dg-colleague', { description: 'touched' } as any)
    await settleWrites()

    expect((registry.doc() as any).diagrams['dg-colleague'].docUrl, 'the colleague\'s meta').toBe(colleagueDoc.url)
    expect(minted, 'documents minted for the colleague\'s diagram').toEqual([])
  })

  /** An answering server: the display comes from it, never from the document. */
  const serverAnswers = () => {
    let generation = 0
    mocks.fetchDiagramRender.mockImplementation(async () => {
      generation += 1
      return { projectionGeneration: generation, workspaceGeneration: generation, objects: [], connections: [], groups: [] }
    })
  }
  const boot = async (landscapeId: string) => {
    localStorage.setItem('maplespire:bootFromServer', 'true')
    serverAnswers()
    const fixture = ordinaryFixture()
    const bridge = await import('./bridge')
    await bridge.startBridge({ landscapeId, versionId: 'current' })
    expect(bridge.isBootFromServerActive()).toBe(true)
    expect(bridge.isRegistrySummaryOnlyActive()).toBe(false)
    return { ...fixture, bridge }
  }
  /** Someone else (a server import, a colleague) writes a diagram. */
  const writtenElsewhere = (registry: any, id: string) => {
    const doc = repo.create<any>({
      name: id, type: 'container', objectIds: ['o1'], connectionIds: [], groupIds: [],
      layouts: { o1: { position: { x: 300, y: 400 }, size: { width: 200, height: 100 } } },
      comments: {}, flows: {}, checkpoints: [],
    })
    const publish = () => registry.change((shard: any) => {
      shard.diagrams[id] = {
        id, name: id, type: 'container', docUrl: doc.url, objectIds: ['o1'], connectionIds: [], groupIds: [],
      }
    })
    return { doc, publish }
  }
  /** What the canvas, the 3D button and Share wait for. */
  const editable = (bridge: any) => ({
    document: bridge.getActiveDiagramHandle()?.url ?? null,
    editReady: useAutomergeStatus.getState().editReady,
  })

  it('a diagram written elsewhere after the boot opens editable, without a reload', async () => {
    const { registry, bridge } = await boot('arrived-after-boot')
    const { doc, publish } = writtenElsewhere(registry, 'dg-imported')
    publish()

    useModelStore.getState().setCurrentDiagram('dg-imported')

    await vi.waitFor(() => expect(editable(bridge)).toEqual({ document: doc.url, editReady: true }), { timeout: 3_000 })
    // And an edit reaches ITS document.
    useModelStore.getState().updateDiagram('dg-imported', { skinId: 'blueprint' } as any)
    await settleWrites()
    expect((doc.doc() as any).skinId).toBe('blueprint')
  })

  it('a shape put on it leaves the journal: its registry entry is found too', async () => {
    const { registry, bridge } = await boot('member-after-arrival')
    const { doc, publish } = writtenElsewhere(registry, 'dg-imported')
    publish()
    useModelStore.getState().setCurrentDiagram('dg-imported')
    await vi.waitFor(() => expect(editable(bridge).editReady).toBe(true), { timeout: 3_000 })

    const { diagramMemberIntents } = await import('./diagramMemberIntents')
    const { workspaceRefKey } = await import('./workspace')
    const workspace = workspaceRefKey({ landscapeId: 'member-after-arrival', versionId: 'current' })
    const added = useModelStore.getState().addObject({
      name: 'Added here', type: 'app', position: { x: 10, y: 20 }, size: { width: 100, height: 50 },
      properties: {}, scope: 'internal', status: 'live',
    } as any)
    // Anti-void: the badge counts the gesture until the documents hold it.
    expect(diagramMemberIntents.pendingCount(workspace)).toBe(1)
    await vi.waitFor(() => expect({
      document: [...(doc.doc() as any).objectIds],
      registry: [...(registry.doc() as any).diagrams['dg-imported'].objectIds],
      notSaved: diagramMemberIntents.pendingCount(workspace),
      awaitingServer: diagramMemberIntents.sentCount(workspace),
    }).toEqual({ document: ['o1', added], registry: ['o1', added], notSaved: 0, awaitingServer: 1 }), { timeout: 5_000 })
  })

  it('a diagram opened before its registry entry arrives becomes editable when it does', async () => {
    const { registry, bridge } = await boot('opened-before-arrival')
    const { doc, publish } = writtenElsewhere(registry, 'dg-linked')
    useModelStore.getState().setCurrentDiagram('dg-linked')
    await settleWrites()
    // Anti-void: opened, displayed, and nothing to attach yet.
    expect(useAutomergeStatus.getState().visualReady).toBe(true)
    expect(editable(bridge)).toEqual({ document: null, editReady: false })
    // Connected, as in the app: a live refresh runs only then.
    useAutomergeStatus.setState({ status: 'ready' })

    publish()

    await vi.waitFor(() => expect(editable(bridge)).toEqual({ document: doc.url, editReady: true }), { timeout: 5_000 })
  })

  it('a document that does not answer holds up nobody, and is asked again after a failure', async () => {
    const { registry, bridge } = await boot('silent-document')
    const { doc, publish } = writtenElsewhere(registry, 'dg-silent')
    const open = writtenElsewhere(registry, 'dg-open')
    open.publish()
    useModelStore.getState().setCurrentDiagram('dg-silent')
    await settleWrites()
    expect(editable(bridge)).toEqual({ document: null, editReady: false })
    let refuse: (error: Error) => void = () => undefined
    const find = repoModule.findDiagramHandle
    let asked = 0
    const spy = vi.spyOn(repoModule, 'findDiagramHandle').mockImplementation((url, role) => {
      if (url !== doc.url) return find(url, role)
      asked += 1
      return new Promise((_, reject) => { refuse = reject })
    })
    useAutomergeStatus.setState({ status: 'ready' })
    publish()
    await vi.waitFor(() => expect(asked).toBe(1), { timeout: 3_000 })

    // Still refreshed meanwhile, and the document is not asked twice.
    const refresh = () => mocks.subscribe.mock.calls.at(-1)![0]({ generation: 1_000 })
    const renders = () => mocks.fetchDiagramRender.mock.calls.length
    const before = renders()
    mocks.fetchDiagramRender.mockImplementation(async () => ({
      projectionGeneration: 1_000, workspaceGeneration: 1_000, objects: [], connections: [], groups: [],
    }))
    refresh()
    await vi.waitFor(() => expect(renders()).toBeGreaterThan(before), { timeout: 3_000 })
    await settleWrites()
    expect(asked).toBe(1)

    // Refused, then the server answers: the next refresh opens it.
    refuse(new Error('unavailable'))
    await settleWrites()
    spy.mockRestore()
    registry.change((shard: any) => { shard.diagrams['dg-open'].name = 'renamed' })
    await vi.waitFor(() => expect(editable(bridge)).toEqual({ document: doc.url, editReady: true }), { timeout: 5_000 })
  })

  it('a document refused at the first open is asked again', async () => {
    const { registry, bridge } = await boot('refused-at-open')
    const { doc, publish } = writtenElsewhere(registry, 'dg-refused')
    publish()
    const find = repoModule.findDiagramHandle
    let asked = 0
    const spy = vi.spyOn(repoModule, 'findDiagramHandle').mockImplementation(async (url, role) => {
      if (url !== doc.url) return find(url, role)
      asked += 1
      throw new Error('unavailable')
    })
    useModelStore.getState().setCurrentDiagram('dg-refused')
    await settleWrites()
    expect(asked).toBeGreaterThan(0)
    expect(editable(bridge)).toEqual({ document: null, editReady: false })
    spy.mockRestore()
    useAutomergeStatus.setState({ status: 'ready' })
    mocks.subscribe.mock.calls.at(-1)![0]({ generation: 1_000 })
    await vi.waitFor(() => expect(editable(bridge)).toEqual({ document: doc.url, editReady: true }), { timeout: 5_000 })
  })

  it('a document that arrives after its diagram was left does not come back over the next one', async () => {
    const { registry, bridge } = await boot('left-before-arrival')
    const { doc, publish } = writtenElsewhere(registry, 'dg-left')
    const next = writtenElsewhere(registry, 'dg-next')
    next.publish()
    useModelStore.getState().setCurrentDiagram('dg-left')
    await settleWrites()
    let arrive: () => void = () => undefined
    const find = repoModule.findDiagramHandle
    let asked = false
    vi.spyOn(repoModule, 'findDiagramHandle').mockImplementation(async (url, role) => {
      if (url === doc.url) {
        asked = true
        await new Promise<void>((resolve) => { arrive = resolve })
      }
      return find(url, role)
    })
    useAutomergeStatus.setState({ status: 'ready' })
    publish()
    await vi.waitFor(() => expect(asked).toBe(true), { timeout: 3_000 })

    useModelStore.getState().setCurrentDiagram('dg-next')
    await vi.waitFor(() => expect(editable(bridge)).toEqual({ document: next.doc.url, editReady: true }), { timeout: 3_000 })
    const release = vi.spyOn(repoModule, 'releaseDocumentRequest')
    arrive()
    await settleWrites()
    expect(editable(bridge)).toEqual({ document: next.doc.url, editReady: true })
    expect(release).toHaveBeenCalledWith(doc.url, 'named-document')
  })

  it('it is listed in a page where no diagram is open', async () => {
    const { registry } = await boot('listed-with-none-open')
    useAutomergeStatus.setState({ status: 'ready' })
    await settleWrites()
    // Anti-void: an empty landscape, on its list.
    expect(useModelStore.getState()).toMatchObject({ currentDiagramId: null, diagrams: [] })

    // Created on the Model objects page: only this session knows it yet.
    const created = useModelStore.getState().addObjectToModel({
      name: 'Created here', type: 'app', properties: {}, scope: 'internal', status: 'live',
    } as any)
    await settleWrites()

    writtenElsewhere(registry, 'dg-imported').publish()

    await vi.waitFor(() => {
      // No server confirms the object here, and a refresh runs only once saved.
      useAutomergeStatus.setState({ status: 'ready' })
      mocks.subscribe.mock.calls.at(-1)![0]({ generation: 41 })
      expect(useModelStore.getState().diagrams.map(({ id }) => id)).toEqual(['dg-imported'])
    }, { timeout: 6_000 })
    expect(useModelStore.getState().objects.map(({ id }) => id)).toEqual([created])
  })

  it('a server event refreshes that page once, not in a loop', async () => {
    await boot('event-with-none-open')
    useAutomergeStatus.setState({ status: 'ready' })
    await settleWrites()
    const refreshes = vi.fn()
    const unsubscribe = useModelStore.subscribe((state, before) => {
      if (state.diagrams !== before.diagrams) refreshes()
    })
    mocks.subscribe.mock.calls.at(-1)![0]({ generation: 41 })
    await settleWrites()
    unsubscribe()
    expect(refreshes).toHaveBeenCalledTimes(1)
  })

  /** Deleted then created again elsewhere: same id, another document (a draft merge does it). */
  const recreated = async (id: string, bootFirst: boolean, land: string) => {
    let registry: any, bridge: any, first: any, known: any
    if (!bootFirst) {
      ({ registry, bridge } = await boot(land))
      first = writtenElsewhere(registry, id)
      first.publish()
    } else {
      localStorage.setItem('maplespire:bootFromServer', 'true')
      serverAnswers()
      registry = ordinaryFixture().registry
      first = writtenElsewhere(registry, id)
      first.publish()
      known = writtenElsewhere(registry, 'dg-other'); known.publish()
      bridge = await import('./bridge')
      await bridge.startBridge({ landscapeId: land, versionId: 'current' })
    }
    const other = known ?? writtenElsewhere(registry, 'dg-other')
    if (!known) other.publish()
    useAutomergeStatus.setState({ status: 'ready' })
    useModelStore.getState().setCurrentDiagram(id)
    await vi.waitFor(() => expect(editable(bridge)).toEqual({ document: first.doc.url, editReady: true }), { timeout: 3_000 })
    useModelStore.getState().setCurrentDiagram('dg-other')
    await vi.waitFor(() => expect(editable(bridge)).toEqual({ document: other.doc.url, editReady: true }), { timeout: 3_000 })
    registry.change((shard: any) => { delete shard.diagrams[id] })
    await settleWrites()
    const second = writtenElsewhere(registry, id)
    second.publish()
    await settleWrites()
    useModelStore.getState().setCurrentDiagram(id)
    await settleWrites()
    await vi.waitFor(() => expect(editable(bridge).editReady).toBe(true), { timeout: 3_000 })
    useModelStore.getState().updateDiagram(id, { skinId: 'blueprint' } as any)
    await settleWrites()
    expect({ newDoc: (second.doc.doc() as any).skinId, orphan: (first.doc.doc() as any).skinId }, 'where my edit went').toEqual({ newDoc: 'blueprint', orphan: undefined })
    expect(editable(bridge).document === second.doc.url ? 'new document' : editable(bridge).document === first.doc.url ? 'OLD document' : 'other').toBe('new document')
  }
  it('recreated elsewhere under the same id, a diagram arrived after the boot opens on its new document', async () => { await recreated('dg-r', false, 'recreated-arrived') })
  it('and so does one known at boot', async () => { await recreated('dg-r', true, 'recreated-known') })

  it('a silent document does not hold up the next diagram named late', async () => {
    const { registry, bridge } = await boot('two')
    const a = writtenElsewhere(registry, 'dg-a')
    const b = writtenElsewhere(registry, 'dg-b')
    const find = repoModule.findDiagramHandle
    const roles: unknown[] = []
    vi.spyOn(repoModule, 'findDiagramHandle').mockImplementation((url, role) => {
      if (url !== a.doc.url) return find(url, role)
      roles.push(role)
      return new Promise(() => undefined)
    })
    useModelStore.getState().setCurrentDiagram('dg-a')
    await settleWrites()
    useAutomergeStatus.setState({ status: 'ready' })
    a.publish()
    await vi.waitFor(() => expect(roles).toEqual(['named-document']), { timeout: 3_000 })
    useModelStore.getState().setCurrentDiagram('dg-b')
    await settleWrites()
    useAutomergeStatus.setState({ status: 'ready' })
    b.publish()
    await vi.waitFor(() => expect(editable(bridge)).toEqual({ document: b.doc.url, editReady: true }), { timeout: 3_000 })
  })

  it('a late refusal of the diagram left does not unmark the open one', async () => {
    const { registry, bridge } = await boot('late-refusal')
    const a = writtenElsewhere(registry, 'dg-a')
    const b = writtenElsewhere(registry, 'dg-b')
    a.publish()
    let refuse: (e: Error) => void = () => undefined
    const find = repoModule.findDiagramHandle
    vi.spyOn(repoModule, 'findDiagramHandle').mockImplementation((url, role) => url === a.doc.url
      ? new Promise((_, reject) => { refuse = reject }) : find(url, role))
    useModelStore.getState().setCurrentDiagram('dg-a')
    await settleWrites()
    useModelStore.getState().setCurrentDiagram('dg-b')
    await settleWrites()
    refuse(new Error('unavailable'))
    await settleWrites()
    useAutomergeStatus.setState({ status: 'ready' })
    b.publish()
    await vi.waitFor(() => expect(editable(bridge)).toEqual({ document: b.doc.url, editReady: true }), { timeout: 3_000 })
  })

  it('a diagram listed from elsewhere is not journaled as created here', async () => {
    const { registry } = await boot('journal')
    await settleWrites()
    await settleWrites()
    writtenElsewhere(registry, 'dg-a').publish()
    useAutomergeStatus.setState({ status: 'ready' })
    await vi.waitFor(() => expect(useModelStore.getState().diagrams).toHaveLength(1), { timeout: 3_000 })
    const { pendingEntityIntents } = await import('./entityIntents')
    const { workspaceRefKey } = await import('./workspace')
    const key = workspaceRefKey({ landscapeId: 'journal', versionId: 'current' })
    const mine = useModelStore.getState().addDiagram({ name: 'Mine', type: 'container', objectIds: [], connectionIds: [], groupIds: [], layouts: {} } as any)
    expect(Boolean(pendingEntityIntents.pendingCreation(key, 'diagram', mine)), 'anti-void').toBe(true)
    useModelStore.getState().updateDiagram('dg-a', { name: 'Renamed here' } as any)
    expect(pendingEntityIntents.has(key, 'diagram', 'dg-a'), 'anti-void 2').toBe(true)
    expect(Boolean(pendingEntityIntents.pendingCreation(key, 'diagram', 'dg-a'))).toBe(false)
  })

  it('a member put on a CLOSED diagram arrived after boot is written, and stays listed', async () => {
    const { registry } = await boot('closed-member')
    const { doc, publish } = writtenElsewhere(registry, 'dg-a')
    publish()
    useAutomergeStatus.setState({ status: 'ready' })
    await vi.waitFor(() => expect(useModelStore.getState().diagrams).toHaveLength(1), { timeout: 3_000 })
    const id = useModelStore.getState().addObjectToModel({ name: 'N', type: 'app', properties: {}, scope: 'internal', status: 'live' } as any)
    useModelStore.getState().updateDiagram('dg-a', { objectIds: ['o1', id] } as any)
    await vi.waitFor(() => expect({ doc: [...(doc.doc() as any).objectIds], reg: [...(registry.doc() as any).diagrams['dg-a'].objectIds] })
      .toEqual({ doc: ['o1', id], reg: ['o1', id] }), { timeout: 6_000 })
  })

  it('a shape put on a closed diagram stays in the list while its write waits', async () => {
    const { registry } = await boot('listed-owing')
    writtenElsewhere(registry, 'dg-a').publish()
    const refresh = () => {
      useAutomergeStatus.setState({ status: 'ready' })
      mocks.subscribe.mock.calls.at(-1)![0]({ generation: 41 })
    }
    refresh()
    await vi.waitFor(() => expect(useModelStore.getState().diagrams).toHaveLength(1), { timeout: 3_000 })
    const { diagramMemberIntents } = await import('./diagramMemberIntents')
    const owed = { diagramId: 'dg-a', list: 'objectIds', id: 'o2', present: true }
    vi.spyOn(diagramMemberIntents, 'pendingDiagramIds').mockReturnValue(['dg-a'])
    vi.spyOn(diagramMemberIntents, 'pending').mockReturnValue([owed as any])
    registry.change((shard: any) => { shard.diagrams['dg-a'].name = 'renamed' })
    await vi.waitFor(() => {
      refresh()
      expect(useModelStore.getState().diagrams[0].name).toBe('renamed')
    }, { timeout: 5_000 })
    expect(useModelStore.getState().diagrams[0].objectIds).toEqual(['o1', 'o2'])
  })

  it('listed twice, a diagram keeps the document the boot chose', async () => {
    const second = repo.create<RegistryShard>({ diagrams: {} } as RegistryShard)
    const { registry } = ordinaryFixture()
    vi.spyOn(repoModule, 'getRegistryShardHandles').mockResolvedValue([registry, second] as any)
    writtenElsewhere(registry, 'dg-twice').publish()
    const chosen = writtenElsewhere(second, 'dg-twice')
    chosen.publish()
    localStorage.setItem('maplespire:bootFromServer', 'true')
    serverAnswers()
    const bridge = await import('./bridge')
    await bridge.startBridge({ landscapeId: 'listed-twice', versionId: 'current' })
    useModelStore.getState().setCurrentDiagram('dg-twice')
    await vi.waitFor(() => expect(editable(bridge)).toEqual({ document: chosen.doc.url, editReady: true }), { timeout: 3_000 })
  })

  it('a summary workspace still asks the server which document a diagram has', async () => {
    serverAnswers()
    const inbox = repo.create<RegistryShard>({ diagrams: {} } as RegistryShard)
    mocks.kv.set('registry-inbox-url', inbox.url)
    ordinaryFixture({ registrySummaryOnly: true } as any)
    const bridge = await import('./bridge')
    await bridge.startBridge({ landscapeId: 'summary-asks', versionId: 'current' })
    expect(bridge.isRegistrySummaryOnlyActive()).toBe(true)
    // This browser's registry inbox names a document the server has replaced.
    writtenElsewhere(inbox, 'dg-s').publish()
    const current = writtenElsewhere(inbox, 'dg-s').doc
    mocks.fetchDiagramMeta.mockResolvedValue({
      meta: { id: 'dg-s', name: 'dg-s', type: 'container', docUrl: current.url, objectIds: [], connectionIds: [], groupIds: [] },
      comments: [], flows: [],
    })
    useModelStore.getState().setCurrentDiagram('dg-s')
    await vi.waitFor(() => expect(editable(bridge)).toEqual({ document: current.url, editReady: true }), { timeout: 5_000 })
  })

  // ── the guards of the lookups, each by what it protects ─────────────────────

  /** A live refresh, as a server event asks for one. */
  const refresh = () => {
    useAutomergeStatus.setState({ status: 'ready' })
    mocks.subscribe.mock.calls.at(-1)![0]({ generation: 1_000 })
  }
  const newDiagram = (name: string) => useModelStore.getState().addDiagram({
    name, type: 'container', objectIds: [], connectionIds: [], groupIds: [], layouts: {},
  } as any)

  it('created here and not published yet, it opens again on its own document', async () => {
    const { registry, bridge } = await boot('own-unpublished')
    const other = writtenElsewhere(registry, 'dg-other')
    other.publish()
    // The local copy is not confirmed: the registry entry waits.
    vi.spyOn(repo, 'flush').mockImplementation(() => new Promise(() => undefined))
    const mine = newDiagram('Mine')
    useModelStore.getState().setCurrentDiagram(mine)
    await vi.waitFor(() => expect(editable(bridge).editReady).toBe(true), { timeout: 3_000 })
    await vi.waitFor(() => expect(editable(bridge).document).not.toBeNull(), { timeout: 3_000 })
    const own = editable(bridge).document
    useModelStore.getState().setCurrentDiagram('dg-other')
    await vi.waitFor(() => expect(editable(bridge)).toEqual({ document: other.doc.url, editReady: true }), { timeout: 3_000 })
    expect((registry.doc() as any).diagrams[mine]?.docUrl || null, 'anti-void: not published').toBeNull()
    useModelStore.getState().setCurrentDiagram(mine)
    await vi.waitFor(() => expect(editable(bridge)).toEqual({ document: own, editReady: true }), { timeout: 3_000 })
  })

  it('its entry moved to another registry shard, a shape put on it still leaves the journal', async () => {
    const second = repo.create<RegistryShard>({ diagrams: {} } as RegistryShard)
    const { registry } = ordinaryFixture()
    vi.spyOn(repoModule, 'getRegistryShardHandles').mockResolvedValue([registry, second] as any)
    writtenElsewhere(registry, 'dg-moved').publish()
    localStorage.setItem('maplespire:bootFromServer', 'true')
    serverAnswers()
    const bridge = await import('./bridge')
    await bridge.startBridge({ landscapeId: 'entry-moved', versionId: 'current' })
    useModelStore.getState().setCurrentDiagram('dg-moved')
    await vi.waitFor(() => expect(editable(bridge).editReady).toBe(true), { timeout: 3_000 })
    const entry = JSON.parse(JSON.stringify((registry.doc() as any).diagrams['dg-moved']))
    second.change((shard: any) => { shard.diagrams['dg-moved'] = entry })
    registry.change((shard: any) => { delete shard.diagrams['dg-moved'] })
    const added = useModelStore.getState().addObject({
      name: 'Added here', type: 'app', position: { x: 10, y: 20 }, size: { width: 100, height: 50 },
      properties: {}, scope: 'internal', status: 'live',
    } as any)
    const { diagramMemberIntents } = await import('./diagramMemberIntents')
    const { workspaceRefKey } = await import('./workspace')
    const workspace = workspaceRefKey({ landscapeId: 'entry-moved', versionId: 'current' })
    await vi.waitFor(() => expect({
      registry: [...(second.doc() as any).diagrams['dg-moved'].objectIds], notSaved: diagramMemberIntents.pendingCount(workspace),
    }).toEqual({ registry: ['o1', added], notSaved: 0 }), { timeout: 5_000 })
  })

  it('a rename waits for the shard that lists the diagram, not for every shard', async () => {
    const second = repo.create<RegistryShard>({ diagrams: {} } as RegistryShard)
    const { registry } = ordinaryFixture()
    vi.spyOn(repoModule, 'getRegistryShardHandles').mockResolvedValue([registry, second] as any)
    localStorage.setItem('maplespire:bootFromServer', 'true')
    serverAnswers()
    const bridge = await import('./bridge')
    await bridge.startBridge({ landscapeId: 'carriers', versionId: 'current' })
    await settleWrites()
    writtenElsewhere(second, 'dg-a').publish()
    refresh()
    await vi.waitFor(() => expect(useModelStore.getState().diagrams).toHaveLength(1), { timeout: 3_000 })
    const { pendingEntityIntents } = await import('./entityIntents')
    const sent = vi.spyOn(pendingEntityIntents, 'markSent')
    useModelStore.getState().updateDiagram('dg-a', { name: 'Renamed here' } as any)
    await vi.waitFor(() => expect(sent).toHaveBeenCalled(), { timeout: 5_000 })
    const carriers = sent.mock.calls.filter(([, kind, ids]) => kind === 'diagram' && ids.includes('dg-a'))
      .map(([, , , , mark]) => (mark as any).carriers.map((carrier: any) => carrier.documentId))
    expect(carriers).toEqual([[second.documentId]])
  })

  it('an entry that arrives while the picture loads, the badge on Saving, needs no other event', async () => {
    const { registry, bridge } = await boot('arrives-while-loading')
    await settleWrites()
    const { doc, publish } = writtenElsewhere(registry, 'dg-mid')
    let paint: () => void = () => undefined
    mocks.fetchDiagramRender.mockImplementationOnce(() => new Promise((resolve) => {
      paint = () => resolve({ projectionGeneration: 9, workspaceGeneration: 9, objects: [], connections: [], groups: [] })
    }))
    useModelStore.getState().setCurrentDiagram('dg-mid')
    await settleWrites()
    // No live refresh runs while something is being saved.
    useAutomergeStatus.setState({ status: 'saving' })
    publish()
    await settleWrites()
    useAutomergeStatus.setState({ status: 'ready' })
    await settleWrites()
    expect(editable(bridge), 'anti-void: nothing has opened it yet').toEqual({ document: null, editReady: false })
    paint()
    await vi.waitFor(() => expect(editable(bridge)).toEqual({ document: doc.url, editReady: true }), { timeout: 3_000 })
  })

  it('a slow ordinary open is not doubled by a live refresh', async () => {
    const { registry } = await boot('slow-open')
    const { doc, publish } = writtenElsewhere(registry, 'dg-slow')
    publish()
    const roles: unknown[] = []
    const find = repoModule.findDiagramHandle
    vi.spyOn(repoModule, 'findDiagramHandle').mockImplementation((url, role) => {
      if (url !== doc.url) return find(url, role)
      roles.push(role ?? 'open')
      return new Promise(() => undefined)
    })
    useModelStore.getState().setCurrentDiagram('dg-slow')
    await vi.waitFor(() => expect(roles).toEqual(['open']), { timeout: 3_000 })
    const before = mocks.fetchDiagramRender.mock.calls.length
    refresh()
    await vi.waitFor(() => expect(mocks.fetchDiagramRender.mock.calls.length, 'anti-void: it ran').toBeGreaterThan(before), { timeout: 3_000 })
    await settleWrites()
    expect(roles).toEqual(['open'])
  })

  it('left and opened again meanwhile, a diagram is not opened once more when the first fetch ends', async () => {
    const { registry, bridge } = await boot('left-and-back')
    const { doc, publish } = writtenElsewhere(registry, 'dg-back')
    const other = writtenElsewhere(registry, 'dg-other')
    other.publish()
    useModelStore.getState().setCurrentDiagram('dg-back')
    await settleWrites()
    let arrive: () => void = () => undefined
    const roles: unknown[] = []
    const find = repoModule.findDiagramHandle
    vi.spyOn(repoModule, 'findDiagramHandle').mockImplementation(async (url, role) => {
      if (url !== doc.url) return find(url, role)
      roles.push(role ?? 'open')
      await new Promise<void>((resolve) => { if (role) arrive = resolve })
      return find(url, role)
    })
    useAutomergeStatus.setState({ status: 'ready' })
    publish()
    await vi.waitFor(() => expect(roles).toEqual(['named-document']), { timeout: 3_000 })
    useModelStore.getState().setCurrentDiagram('dg-other')
    await vi.waitFor(() => expect(editable(bridge).document).toBe(other.doc.url), { timeout: 3_000 })
    useModelStore.getState().setCurrentDiagram('dg-back')
    await vi.waitFor(() => expect(roles).toEqual(['named-document', 'open']), { timeout: 3_000 })
    await settleWrites()
    arrive()
    await settleWrites()
    expect(roles).toEqual(['named-document', 'open'])
  })

  it('a summary workspace with no diagram open leaves its list to the server', async () => {
    serverAnswers()
    ordinaryFixture({ registrySummaryOnly: true } as any)
    const bridge = await import('./bridge')
    await bridge.startBridge({ landscapeId: 'summary-list', versionId: 'current' })
    expect(bridge.isRegistrySummaryOnlyActive()).toBe(true)
    await settleWrites()
    const listed = useModelStore.getState().diagrams
    refresh()
    await settleWrites()
    expect(useModelStore.getState().currentDiagramId).toBeNull()
    expect(useModelStore.getState().diagrams).toBe(listed)
  })

  it('created here and not confirmed, it keeps its own document though another entry names one', async () => {
    const { registry, bridge } = await boot('own-unconfirmed')
    const other = writtenElsewhere(registry, 'dg-other')
    other.publish()
    vi.spyOn(repo, 'flush').mockImplementation(() => new Promise(() => undefined))
    const mine = newDiagram('Mine')
    useModelStore.getState().setCurrentDiagram(mine)
    await vi.waitFor(() => expect(editable(bridge).document).not.toBeNull(), { timeout: 3_000 })
    const own = editable(bridge).document
    useModelStore.getState().setCurrentDiagram('dg-other')
    await vi.waitFor(() => expect(editable(bridge)).toEqual({ document: other.doc.url, editReady: true }), { timeout: 3_000 })
    const theirs = writtenElsewhere(registry, mine)
    theirs.publish()
    useModelStore.getState().setCurrentDiagram(mine)
    await vi.waitFor(() => expect(editable(bridge).editReady).toBe(true), { timeout: 3_000 })
    expect(own).not.toBe(theirs.doc.url)
    expect(editable(bridge).document).toBe(own)
  })

  it('named by no entry any more, it still opens on the document this page knows', async () => {
    const { registry, bridge } = await boot('entry-gone')
    const { doc, publish } = writtenElsewhere(registry, 'dg-gone')
    const other = writtenElsewhere(registry, 'dg-other')
    publish()
    other.publish()
    useModelStore.getState().setCurrentDiagram('dg-gone')
    await vi.waitFor(() => expect(editable(bridge).document).toBe(doc.url), { timeout: 3_000 })
    useModelStore.getState().setCurrentDiagram('dg-other')
    await vi.waitFor(() => expect(editable(bridge).document).toBe(other.doc.url), { timeout: 3_000 })
    registry.change((shard: any) => { delete shard.diagrams['dg-gone'] })
    useModelStore.getState().setCurrentDiagram('dg-gone')
    await vi.waitFor(() => expect(editable(bridge)).toEqual({ document: doc.url, editReady: true }), { timeout: 3_000 })
  })

  it('deleted here and elsewhere at once, the deletion waits for the shard that listed it', async () => {
    const second = repo.create<RegistryShard>({ diagrams: {} } as RegistryShard)
    const { registry } = ordinaryFixture()
    vi.spyOn(repoModule, 'getRegistryShardHandles').mockResolvedValue([registry, second] as any)
    writtenElsewhere(second, 'dg-a').publish()
    writtenElsewhere(second, 'dg-b').publish()
    localStorage.setItem('maplespire:bootFromServer', 'true')
    serverAnswers()
    const bridge = await import('./bridge')
    await bridge.startBridge({ landscapeId: 'deleted-twice', versionId: 'current' })
    await settleWrites()
    refresh()
    await vi.waitFor(() => expect(useModelStore.getState().diagrams).toHaveLength(2), { timeout: 3_000 })
    const { pendingEntityIntents } = await import('./entityIntents')
    const sent = vi.spyOn(pendingEntityIntents, 'markSent')
    second.change((shard: any) => { delete shard.diagrams['dg-a'] })
    useModelStore.getState().deleteDiagram('dg-a')
    await vi.waitFor(() => expect(sent).toHaveBeenCalled(), { timeout: 5_000 })
    const carriers = sent.mock.calls.filter(([, kind, ids]) => kind === 'diagram' && ids.includes('dg-a'))
      .map(([, , , , mark]) => (mark as any).carriers.map((carrier: any) => carrier.documentId))
    expect(carriers).toEqual([[second.documentId]])
  })

  // ── Shapes whose places are in the document only (a DSL import) ─────────────
  const unplaced = (generation: number) => ({
    projectionGeneration: generation, workspaceGeneration: generation, connections: [], groups: [],
    objects: ['web', 'api'].map((id) => ({ id, name: id, position: { x: 0, y: 0 } })),
  })
  let drawn = 100
  /** One change elsewhere, that the next picture covers: one refresh. */
  const refreshOnce = () => {
    useAutomergeStatus.setState({ status: 'ready' })
    mocks.subscribe.mock.calls.at(-1)![0]({ generation: drawn + 1 })
  }
  const drawsUnplaced = () => mocks.fetchDiagramRender.mockImplementation(async () => unplaced(drawn += 1))
  const names = () => useModelStore.getState().objects.map((object) => object.name)
  const drawsRenamed = () => mocks.fetchDiagramRender.mockImplementation(async () => {
    const picture = unplaced(drawn += 1)
    picture.objects[0].name = 'renamed'
    return picture
  })
  const imported = (registry: any, id: string) => {
    const body = { name: id, type: 'container', objectIds: ['web', 'api'], connectionIds: [], groupIds: [] }
    const layouts = Object.fromEntries(body.objectIds.map((object, i) =>
      [object, { position: { x: 80, y: 90 + 220 * i }, size: { width: 150, height: 100 } }]))
    const doc = repo.create<any>({ ...body, layouts, comments: {}, flows: {}, checkpoints: [] })
    return { doc, layouts, publish: () => registry.change((shard: any) => { shard.diagrams[id] = { ...body, id, docUrl: doc.url } }) }
  }
  const screen = () => {
    const { visualReady, editReady, placesPending } = useAutomergeStatus.getState()
    return { visualReady, editReady, placesPending }
  }
  const PLACED = { visualReady: true, editReady: true, placesPending: false }
  const PILE = { visualReady: true, editReady: false, placesPending: true }
  /** Each request for this document waits until it is answered by the test. */
  const holdDocument = (url: string) => {
    const find = repoModule.findDiagramHandle
    const asked: { role: unknown; answer: () => void; refuse: () => void }[] = []
    vi.spyOn(repoModule, 'findDiagramHandle').mockImplementation(async (wanted, role) => {
      if (wanted === url) {
        await new Promise<void>((answer, reject) => asked.push({ role, answer, refuse: () => reject(new Error('refused')) }))
      }
      return find(wanted, role)
    })
    return asked
  }

  it('displayed without its document, it stays displayed while it opens again', async () => {
    const { registry, bridge } = await boot('no-loader-again')
    drawsUnplaced()
    const { doc, publish } = imported(registry, 'dg-kept')
    useModelStore.getState().setCurrentDiagram('dg-kept')
    await vi.waitFor(() => expect(screen().visualReady).toBe(true), { timeout: 3_000 })
    await settleWrites()
    let loaders = 0
    const stop = useAutomergeStatus.subscribe((now) => { if (!now.visualReady) loaders += 1 })
    const waiting: (() => void)[] = []
    mocks.fetchDiagramRender.mockImplementation(() => new Promise((resolve) => waiting.push(() => resolve(unplaced(drawn += 1)))))
    publish()
    refreshOnce()
    await vi.waitFor(() => expect(waiting.length).toBeGreaterThan(0), { timeout: 5_000 })
    await settleWrites()
    drawsUnplaced()
    waiting.forEach((answer) => answer())
    await vi.waitFor(() => expect({ ...editable(bridge), ...screen() }).toEqual({ document: doc.url, ...PLACED }), { timeout: 5_000 })
    stop()
    expect(loaders).toBe(0)
  }, 20_000)

  it('the refusal of a visit already left marks nothing on the next one', async () => {
    const { registry, bridge } = await boot('late-refusal')
    drawsUnplaced()
    const { doc, publish } = imported(registry, 'dg-twice')
    const other = writtenElsewhere(registry, 'dg-other')
    publish()
    other.publish()
    const asked = holdDocument(doc.url)
    useModelStore.getState().setCurrentDiagram('dg-twice')
    await vi.waitFor(() => expect(asked).toHaveLength(1), { timeout: 3_000 })
    useModelStore.getState().setCurrentDiagram('dg-other')
    await vi.waitFor(() => expect(editable(bridge).document).toBe(other.doc.url), { timeout: 3_000 })
    useModelStore.getState().setCurrentDiagram('dg-twice')
    await vi.waitFor(() => expect(asked).toHaveLength(2), { timeout: 3_000 })
    asked[0].refuse()
    await settleWrites()
    refresh()
    await settleWrites()
    expect(asked.map(({ role }) => role)).toEqual([undefined, undefined])
    asked[1].answer()
    await vi.waitFor(() => expect({ ...editable(bridge), ...screen() }).toEqual({ document: doc.url, ...PLACED }), { timeout: 5_000 })
  }, 20_000)

  it('a request of the version left opens nothing again in the next one', async () => {
    const { registry, bridge } = await boot('version-left')
    drawsUnplaced()
    const { doc, publish } = imported(registry, 'dg-same')
    useModelStore.getState().setCurrentDiagram('dg-same')
    await vi.waitFor(() => expect(screen().visualReady).toBe(true), { timeout: 3_000 })
    const asked = holdDocument(doc.url)
    publish()
    refresh()
    await vi.waitFor(() => expect(asked).toHaveLength(1), { timeout: 5_000 })
    bridge.stopBridge()
    useModelStore.setState({ currentDiagramId: null, diagrams: [], objects: [] })
    ordinaryFixture()
    await bridge.startBridge({ landscapeId: 'version-left', versionId: 'draft' })
    useModelStore.getState().setCurrentDiagram('dg-same')
    await vi.waitFor(() => expect(screen().visualReady).toBe(true), { timeout: 3_000 })
    await settleWrites()
    const draws = mocks.fetchDiagramRender.mock.calls.length
    asked[0].answer()
    await settleWrites()
    expect(mocks.fetchDiagramRender.mock.calls.length).toBe(draws)
    expect(editable(bridge).document).toBeNull()
  }, 20_000)

  it('its document here and no picture from the server, it keeps the one displayed and asks again', async () => {
    const { registry, bridge } = await boot('no-picture')
    drawsUnplaced()
    const { doc, publish } = imported(registry, 'dg-no-picture')
    useModelStore.getState().setCurrentDiagram('dg-no-picture')
    await vi.waitFor(() => expect(useModelStore.getState().objects).toHaveLength(2), { timeout: 3_000 })
    await settleWrites()
    const asked = holdDocument(doc.url)
    publish()
    refreshOnce()
    await vi.waitFor(() => expect(asked).toHaveLength(1), { timeout: 5_000 })
    await settleWrites()
    mocks.fetchDiagramRender.mockImplementation(async () => undefined)
    asked[0].answer()
    await settleWrites()
    expect(useModelStore.getState().objects).toHaveLength(2)
    expect(screen()).toMatchObject({ visualReady: true, editReady: false })
    drawsUnplaced()
    vi.mocked(repoModule.findDiagramHandle).mockResolvedValue(doc as any)
    refreshOnce()
    await vi.waitFor(() => expect({ ...editable(bridge), ...screen() }).toEqual({ document: doc.url, ...PLACED }), { timeout: 5_000 })
  }, 20_000)

  it('refused on the next visit, it opens on what the visit before had asked for', async () => {
    const { registry, bridge } = await boot('asked-before')
    drawsUnplaced()
    const { doc, publish } = imported(registry, 'dg-back')
    const other = writtenElsewhere(registry, 'dg-other')
    other.publish()
    useModelStore.getState().setCurrentDiagram('dg-back')
    await vi.waitFor(() => expect(screen().visualReady).toBe(true), { timeout: 3_000 })
    await settleWrites()
    const asked = holdDocument(doc.url)
    publish()
    refreshOnce()
    await vi.waitFor(() => expect(asked).toHaveLength(1), { timeout: 5_000 })
    useModelStore.getState().setCurrentDiagram('dg-other')
    await vi.waitFor(() => expect(editable(bridge).document).toBe(other.doc.url), { timeout: 3_000 })
    useModelStore.getState().setCurrentDiagram('dg-back')
    await vi.waitFor(() => expect(asked).toHaveLength(2), { timeout: 3_000 })
    asked[1].refuse()
    await settleWrites()
    expect(editable(bridge).document).toBeNull()
    vi.mocked(repoModule.findDiagramHandle).mockResolvedValue(doc as any)
    asked[0].answer()
    // No refresh: nothing else would ask before the next change.
    await vi.waitFor(() => expect({ ...editable(bridge), ...screen() }).toEqual({ document: doc.url, ...PLACED }), { timeout: 5_000 })
  }, 20_000)

  it('a refresh of the version left does not make the next one draw in a loop', async () => {
    const { registry, bridge } = await boot('generation-left')
    const { doc, publish } = writtenElsewhere(registry, 'dg-v')
    publish()
    useModelStore.getState().setCurrentDiagram('dg-v')
    await vi.waitFor(() => expect(editable(bridge)).toEqual({ document: doc.url, editReady: true }), { timeout: 3_000 })
    await settleWrites()
    let late: () => void = () => undefined
    const calls = mocks.fetchDiagramRender.mock.calls
    const before = calls.length
    const drawing = (generation: number) => (
      { projectionGeneration: generation, workspaceGeneration: generation, objects: [], connections: [], groups: [] })
    mocks.fetchDiagramRender.mockImplementationOnce(() => new Promise((resolve) => { late = () => resolve(drawing(500)) }))
    useAutomergeStatus.setState({ status: 'ready' })
    mocks.subscribe.mock.calls.at(-1)![0]({ generation: 500 })
    await vi.waitFor(() => expect(calls.length).toBe(before + 1), { timeout: 5_000 })
    bridge.stopBridge()
    useModelStore.setState({ currentDiagramId: null, diagrams: [], objects: [] })

    const other = writtenElsewhere(ordinaryFixture().registry, 'dg-v')
    other.publish()
    mocks.fetchDiagramRender.mockImplementation(async () => drawing(3))
    await bridge.startBridge({ landscapeId: 'generation-left', versionId: 'draft' })
    useModelStore.getState().setCurrentDiagram('dg-v')
    await vi.waitFor(() => expect(editable(bridge)).toEqual({ document: other.doc.url, editReady: true }), { timeout: 5_000 })
    useAutomergeStatus.setState({ status: 'ready' })
    await settleWrites()
    const steady = calls.length
    late()
    await settleWrites()
    expect(calls.length).toBe(steady)
  }, 20_000)

  it('a document that arrives after 6 s: a loader, then shapes said not placed, then editable on its own', async () => {
    const { registry, bridge } = await boot('places-late')
    drawsUnplaced()
    const { doc, layouts, publish } = imported(registry, 'dg-dsl')
    publish()
    const asked = holdDocument(doc.url)
    const heads = doc.heads()
    useModelStore.getState().setCurrentDiagram('dg-dsl')
    await new Promise((resolve) => setTimeout(resolve, 3_000))
    expect(screen()).toMatchObject({ visualReady: false, editReady: false })
    await new Promise((resolve) => setTimeout(resolve, 3_000))
    expect(screen()).toEqual(PILE)
    expect(doc.heads()).toEqual(heads)
    // Meanwhile a colleague renames a shape: the picture of the open is old.
    drawsRenamed()
    refreshOnce()
    await vi.waitFor(() => expect(names()).toContain('renamed'), { timeout: 3_000 })
    expect(screen()).toEqual(PILE)
    asked[0].answer()
    await vi.waitFor(() => expect({ ...editable(bridge), ...screen() }).toEqual({ document: doc.url, ...PLACED }), { timeout: 5_000 })
    expect(useModelStore.getState().getCurrentDiagram()?.layouts).toEqual(layouts)
    await settleWrites()
    expect((doc.doc() as any).layouts).toEqual(layouts)
    expect(names()).toContain('renamed')
    expect(screen()).toEqual(PLACED)
  }, 20_000)

  it('refused, or opened before its entry, a diagram without its places says so', async () => {
    const { registry, bridge } = await boot('places-refused')
    drawsUnplaced()
    const refused = imported(registry, 'dg-refused')
    refused.publish()
    const asked = holdDocument(refused.doc.url)
    useModelStore.getState().setCurrentDiagram('dg-refused')
    await vi.waitFor(() => expect(asked).toHaveLength(1), { timeout: 3_000 })
    asked[0].refuse()
    await vi.waitFor(() => expect(screen()).toEqual(PILE), { timeout: 3_000 })
    const early = imported(registry, 'dg-early')
    useModelStore.getState().setCurrentDiagram('dg-early')
    await vi.waitFor(() => expect(screen()).toEqual(PILE), { timeout: 3_000 })
    early.publish()
    refreshOnce()
    await vi.waitFor(() => expect({ ...editable(bridge), ...screen() }).toEqual({ document: early.doc.url, ...PLACED }), { timeout: 5_000 })
  }, 20_000)

  it('the notice follows each picture: none on an empty one, on with the pile, off with the places', async () => {
    const { bridge } = await boot('places-by-refresh')
    mocks.fetchDiagramRender.mockImplementation(async () => undefined)
    useModelStore.getState().setCurrentDiagram('dg-follow')
    await vi.waitFor(() => expect(screen()).toEqual({ ...PILE, placesPending: false }), { timeout: 3_000 })
    await settleWrites()
    drawsUnplaced()
    refreshOnce()
    await vi.waitFor(() => expect(screen()).toEqual(PILE), { timeout: 3_000 })
    await settleWrites()
    const placed = unplaced(drawn += 1)
    placed.objects[1].position = { x: 400, y: 0 }
    mocks.fetchDiagramRender.mockImplementation(async () => placed)
    refreshOnce()
    await vi.waitFor(() => expect(screen()).toEqual({ ...PILE, placesPending: false }), { timeout: 3_000 })
    await settleWrites()
    drawsUnplaced()
    refreshOnce()
    await vi.waitFor(() => expect(screen()).toEqual(PILE), { timeout: 3_000 })
    bridge.stopBridge()
    expect(screen().placesPending).toBe(false)
  }, 20_000)

  it('offline, a diagram this browser holds opens placed and never says otherwise', async () => {
    const { registry, bridge } = await boot('places-offline')
    const { doc, layouts, publish } = imported(registry, 'dg-cached')
    publish()
    const { __setDiagramRenderCacheForTest } = await import('../modelQuery/diagramRender')
    __setDiagramRenderCacheForTest({
      getDiagramRender: async () => ({ generation: 7, payload: { ...unplaced(7) } }),
    } as any)
    mocks.fetchDiagramRender.mockRejectedValue(new TypeError('Failed to fetch'))
    const said: boolean[] = []
    const stop = useAutomergeStatus.subscribe((now) => { if (now.visualReady && now.placesPending) said.push(true) })
    try {
      useModelStore.getState().setCurrentDiagram('dg-cached')
      await vi.waitFor(() => expect({ ...editable(bridge), ...screen() }).toEqual({ document: doc.url, ...PLACED }), { timeout: 5_000 })
      expect(useModelStore.getState().objects, 'anti-void: the cached picture').toHaveLength(2)
      expect(useModelStore.getState().getCurrentDiagram()?.layouts).toEqual(layouts)
    } finally {
      stop()
      __setDiagramRenderCacheForTest(null)
    }
    expect(said).toEqual([])
  }, 20_000)

  it('opened again on a picture older than the one displayed, it comes back to the newer', async () => {
    const { registry, bridge } = await boot('older-picture')
    drawsUnplaced()
    const { doc, publish } = imported(registry, 'dg-older')
    useModelStore.getState().setCurrentDiagram('dg-older')
    await vi.waitFor(() => expect(names()).toHaveLength(2), { timeout: 3_000 })
    await settleWrites()
    const asked = holdDocument(doc.url)
    publish()
    refreshOnce()
    await vi.waitFor(() => expect(asked).toHaveLength(1), { timeout: 5_000 })
    await settleWrites()
    vi.mocked(repoModule.findDiagramHandle).mockResolvedValue(doc as any)
    let late: () => void = () => undefined
    const old = unplaced(drawn += 1)
    const before = mocks.fetchDiagramRender.mock.calls.length
    mocks.fetchDiagramRender.mockImplementationOnce(() => new Promise((resolve) => { late = () => resolve(old) }))
    asked[0].answer()
    await vi.waitFor(() => expect(mocks.fetchDiagramRender.mock.calls.length).toBe(before + 1), { timeout: 3_000 })
    drawsRenamed()
    refreshOnce()
    await vi.waitFor(() => expect(names()).toContain('renamed'), { timeout: 3_000 })
    late()
    await vi.waitFor(() => expect({ ...editable(bridge), ...screen() }).toEqual({ document: doc.url, ...PLACED }), { timeout: 5_000 })
    await settleWrites()
    expect(names()).toContain('renamed')
  }, 20_000)

  it('the document arrives while a refresh is on its way: the newer picture is not lost', async () => {
    const { registry, bridge } = await boot('refresh-outrun')
    drawsUnplaced()
    const { doc, publish } = imported(registry, 'dg-outrun')
    publish()
    // The picture of the open is the latest one: only the refresh below is newer.
    await settleWrites()
    const asked = holdDocument(doc.url)
    const opened = mocks.fetchDiagramRender.mock.calls.length
    useModelStore.getState().setCurrentDiagram('dg-outrun')
    await vi.waitFor(() => expect(names()).toHaveLength(2), { timeout: 3_000 })
    await settleWrites()
    let late: () => void = () => undefined
    const before = mocks.fetchDiagramRender.mock.calls.length
    expect(before, 'anti-void: the open drew once, nothing else did').toBe(opened + 1)
    refreshOnce()
    const newer = unplaced(drawn += 1)
    newer.objects[0].name = 'renamed'
    mocks.fetchDiagramRender.mockImplementationOnce(() => new Promise((resolve) => { late = () => resolve(newer) }))
    await vi.waitFor(() => expect(mocks.fetchDiagramRender.mock.calls.length).toBe(before + 1), { timeout: 3_000 })
    drawsRenamed()
    asked[0].answer()
    await vi.waitFor(() => expect({ ...editable(bridge), ...screen() }).toEqual({ document: doc.url, ...PLACED }), { timeout: 5_000 })
    late()
    await vi.waitFor(() => expect(names()).toContain('renamed'), { timeout: 3_000 })
  }, 20_000)

  it('displayed before its entry, it opens as the entry arrives, though a save is under way', async () => {
    const { registry, bridge } = await boot('entry-late')
    drawsUnplaced()
    const { doc, publish } = imported(registry, 'dg-late')
    useModelStore.getState().setCurrentDiagram('dg-late')
    await vi.waitFor(() => expect(screen()).toEqual(PILE), { timeout: 3_000 })
    await settleWrites()
    // No refresh runs in this state, and none is asked when it ends.
    useAutomergeStatus.setState({ status: 'saving' })
    publish()
    await vi.waitFor(() => expect({ ...editable(bridge), ...screen() }).toEqual({ document: doc.url, ...PLACED }), { timeout: 3_000 })
  }, 20_000)

  it('an ordinary open draws once: its own picture is not older than itself', async () => {
    const { registry, bridge } = await boot('one-draw')
    drawsUnplaced()
    const { doc, publish } = imported(registry, 'dg-once')
    publish()
    await settleWrites()
    useAutomergeStatus.setState({ status: 'ready' })
    await settleWrites()
    const before = mocks.fetchDiagramRender.mock.calls.length
    useModelStore.getState().setCurrentDiagram('dg-once')
    await vi.waitFor(() => expect(editable(bridge)).toEqual({ document: doc.url, editReady: true }), { timeout: 3_000 })
    await settleWrites()
    expect(mocks.fetchDiagramRender.mock.calls.length).toBe(before + 1)
  }, 20_000)

  it('left while its new picture loads, a diagram does not come back over the next one', async () => {
    const { registry, bridge } = await boot('left-while-drawing')
    drawsUnplaced()
    const { publish } = imported(registry, 'dg-first')
    const other = writtenElsewhere(registry, 'dg-next')
    other.publish()
    useModelStore.getState().setCurrentDiagram('dg-first')
    await vi.waitFor(() => expect(screen()).toEqual(PILE), { timeout: 3_000 })
    await settleWrites()
    const waiting: (() => void)[] = []
    mocks.fetchDiagramRender.mockImplementation(() => new Promise((resolve) => waiting.push(() => resolve(unplaced(drawn += 1)))))
    publish()
    await vi.waitFor(() => expect(waiting.length).toBeGreaterThan(0), { timeout: 5_000 })
    await settleWrites()
    drawsUnplaced()
    useModelStore.getState().setCurrentDiagram('dg-next')
    await vi.waitFor(() => expect(editable(bridge)).toEqual({ document: other.doc.url, editReady: true }), { timeout: 3_000 })
    waiting.forEach((answer) => answer())
    await settleWrites()
    expect(editable(bridge)).toEqual({ document: other.doc.url, editReady: true })
  }, 20_000)

  it('here for the reopening, then refused by the open itself, a document is not asked for in a loop', async () => {
    const { registry, bridge } = await boot('refused-again')
    drawsUnplaced()
    const { doc, publish } = imported(registry, 'dg-loop')
    useModelStore.getState().setCurrentDiagram('dg-loop')
    await vi.waitFor(() => expect(screen()).toEqual(PILE), { timeout: 3_000 })
    await settleWrites()
    const find = repoModule.findDiagramHandle
    let refusals = 0
    vi.spyOn(repoModule, 'findDiagramHandle').mockImplementation(async (wanted, role) => {
      if (wanted !== doc.url || role) return find(wanted, role)
      refusals += 1
      // Ends the loop this test looks for, instead of the test run.
      if (refusals > 20) return find(wanted, role)
      throw new Error('refused')
    })
    // No refresh runs in this state: each one may ask again, once.
    useAutomergeStatus.setState({ status: 'saving' })
    publish()
    await vi.waitFor(() => expect(refusals).toBeGreaterThan(0), { timeout: 5_000 })
    await settleWrites()
    expect(refusals).toBe(1)
    expect(editable(bridge)).toEqual({ document: null, editReady: false })
  }, 20_000)

  it('the wait of the diagram left does not cut short the wait of the next one', async () => {
    const { registry } = await boot('two-waits')
    drawsUnplaced()
    const one = imported(registry, 'dg-one')
    const two = imported(registry, 'dg-two')
    one.publish()
    two.publish()
    await settleWrites()
    const find = repoModule.findDiagramHandle
    vi.spyOn(repoModule, 'findDiagramHandle').mockImplementation((wanted, role) => (
      wanted === one.doc.url || wanted === two.doc.url ? new Promise(() => undefined) : find(wanted, role)))
    useModelStore.getState().setCurrentDiagram('dg-one')
    await new Promise((resolve) => setTimeout(resolve, 3_000))
    useModelStore.getState().setCurrentDiagram('dg-two')
    await new Promise((resolve) => setTimeout(resolve, 3_000))
    expect(screen()).toMatchObject({ visualReady: false, editReady: false })
    await vi.waitFor(() => expect(screen()).toEqual(PILE), { timeout: 4_000 })
  }, 20_000)

  it('a lone shape at the origin is a place like another: no loader, no notice', async () => {
    const { registry } = await boot('lone-shape')
    mocks.fetchDiagramRender.mockImplementation(async () => {
      const picture = unplaced(drawn += 1)
      return { ...picture, objects: picture.objects.slice(0, 1) }
    })
    const { doc, publish } = writtenElsewhere(registry, 'dg-lone')
    publish()
    await settleWrites()
    holdDocument(doc.url)
    useModelStore.getState().setCurrentDiagram('dg-lone')
    await vi.waitFor(() => expect(screen()).toEqual({ ...PILE, placesPending: false }), { timeout: 3_000 })
  }, 20_000)

  it('open for editing, shapes that are all at the origin are where they are: no notice', async () => {
    const { registry, bridge } = await boot('really-at-origin')
    drawsUnplaced()
    const { doc, publish } = imported(registry, 'dg-origin')
    doc.change((d: any) => { delete d.layouts })
    publish()
    useModelStore.getState().setCurrentDiagram('dg-origin')
    await vi.waitFor(() => expect({ ...editable(bridge), ...screen() }).toEqual({ document: doc.url, ...PLACED }), { timeout: 3_000 })
    await settleWrites()
    drawsRenamed()
    refreshOnce()
    await vi.waitFor(() => expect(names()).toContain('renamed'), { timeout: 3_000 })
    expect(screen()).toEqual(PLACED)
  }, 20_000)

  it('a summary workspace, whose pictures carry the places, neither waits nor says they are missing', async () => {
    drawsUnplaced()
    const inbox = repo.create<RegistryShard>({ diagrams: {} } as RegistryShard)
    mocks.kv.set('registry-inbox-url', inbox.url)
    ordinaryFixture({ registrySummaryOnly: true } as any)
    const bridge = await import('./bridge')
    await bridge.startBridge({ landscapeId: 'summary-places', versionId: 'current' })
    expect(bridge.isRegistrySummaryOnlyActive()).toBe(true)
    const { doc } = imported(inbox, 'dg-sum')
    mocks.fetchDiagramMeta.mockResolvedValue({
      meta: { id: 'dg-sum', name: 'dg-sum', type: 'container', docUrl: doc.url, objectIds: ['web', 'api'], connectionIds: [], groupIds: [] },
      comments: [], flows: [],
    })
    const asked = holdDocument(doc.url)
    useModelStore.getState().setCurrentDiagram('dg-sum')
    await vi.waitFor(() => expect(asked).toHaveLength(1), { timeout: 3_000 })
    await vi.waitFor(() => expect(screen()).toEqual({ ...PILE, placesPending: false }), { timeout: 3_000 })
    expect(names(), 'anti-void: the picture is here').toHaveLength(2)
  }, 20_000)

  it('displayed before its entry, it opens when a new registry shard brings it', async () => {
    const { bridge } = await boot('entry-in-new-shard')
    drawsUnplaced()
    const second = repo.create<RegistryShard>({ diagrams: {} } as RegistryShard)
    const { doc, publish } = imported(second, 'dg-shard')
    publish()
    useModelStore.getState().setCurrentDiagram('dg-shard')
    await vi.waitFor(() => expect(screen()).toEqual(PILE), { timeout: 3_000 })
    await settleWrites()
    useAutomergeStatus.setState({ status: 'saving' })
    const root = await repoModule.getRootHandle({ landscapeId: 'entry-in-new-shard', versionId: 'current' } as any)
    root!.change((d: any) => { d.shardUrls.push(second.url) })
    await vi.waitFor(() => expect({ ...editable(bridge), ...screen() }).toEqual({ document: doc.url, ...PLACED }), { timeout: 3_000 })
  }, 20_000)

  it('created here with its places, before any document holds them, it is never said to miss them', async () => {
    await boot('places-in-the-page')
    drawsUnplaced()
    const layouts = Object.fromEntries(['web', 'api'].map((id, i) =>
      [id, { position: { x: 80, y: 90 + 220 * i }, size: { width: 150, height: 100 } }]))
    const said: boolean[] = []
    let drawnHere = 0
    const stop = useAutomergeStatus.subscribe((now) => { if (now.placesPending) said.push(true) })
    const stopStore = useModelStore.subscribe((now) => {
      if (now.objects.length === 2 && !useAutomergeStatus.getState().editReady) drawnHere += 1
    })
    const id = useModelStore.getState().addDiagram({
      name: 'here', type: 'container', objectIds: ['web', 'api'], connectionIds: [], groupIds: [], layouts,
    } as any)
    useModelStore.getState().setCurrentDiagram(id as any)
    await vi.waitFor(() => expect(screen().editReady).toBe(true), { timeout: 5_000 })
    stop()
    stopStore()
    expect(drawnHere, 'anti-void: a picture of the pile came before its document').toBeGreaterThan(0)
    expect(said).toEqual([])
    expect(useModelStore.getState().getCurrentDiagram()?.layouts).toEqual(layouts)
  }, 20_000)
})
