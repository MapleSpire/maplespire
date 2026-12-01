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
 * T-SUM-1c: a rename typed right after a creation, on the summary contract,
 * must reach the new diagram's DiagramDoc — the document whose projection
 * (`mergeDiagramDocOverRow`, the document wins over the row) names the row a
 * colleague sees — even when the next creation follows at once.
 *
 * The UI sequence of `e2e/boot/summary-registry-concurrency.spec.ts`: the nav
 * menu's create (addDiagram + setCurrentDiagram), the name field
 * (updateDiagram), then the next create. The server's answer for the brand-new
 * id (a 404 render, a 404 meta) takes `RENDER_LATENCY_MS`, the window in which
 * the opening of the new diagram has not attached its DiagramDoc yet.
 * Fixture: the bridgeSummaryViewWrite.test.ts summary workspace.
 */

// @vitest-environment jsdom

/* eslint-disable @typescript-eslint/no-explicit-any */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as repoModule from './repo'
import { repo } from './repo'
import { DEFAULT_WORKSPACE_REF } from './workspace'
import { OVERLAY_WRITE_HEAD_VERSION } from './overlayWriteHead'
import { useModelStore } from '../../stores/modelStore'
import { useAutomergeStatus } from '../../stores/automergeStatusStore'
import type { DiagramDoc, ModelMeta, RegistryShard, RootDoc } from './types'
import type { AutomergeUrl } from '@automerge/automerge-repo'

const kv = new Map<string, unknown>()
vi.mock('../modelQuery/kvStore', () => ({
  workspaceKvStore: () => ({
    get: async (key: string) => kv.get(key),
    set: async (key: string, value: unknown) => { kv.set(key, value) },
    del: async (key: string) => { kv.delete(key) },
    update: async (key: string, fn: (value: unknown) => unknown) => {
      kv.set(key, fn(kv.get(key)))
    },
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

const SERVER_OWNED = 'dg-server-owned'
const DEFAULT_NAME = 'New Context diagram'
/** The server's answer for a brand-new id: longer than the write debounce
 * (150 ms), as on a loaded stack. */
const RENDER_LATENCY_MS = 400

function diagramMeta(id: string, name: string) {
  return { id, name, type: 'container', docUrl: '', objectIds: [], connectionIds: [], groupIds: [] }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function settleWrites(): Promise<void> {
  await sleep(300)
  await sleep(0)
  await sleep(100)
  await sleep(0)
}

function summaryFixture() {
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
  const writeHead = repo.create<RegistryShard>({ diagrams: {} } as RegistryShard)
  const registryBase = repo.create<RegistryShard>({ diagrams: {} } as RegistryShard)
  const root = repo.create<RootDoc>({
    modelUrl: '',
    modelMetaUrl: meta.url,
    shardUrls: [registryBase.url],
    registryWriteUrl: writeHead.url,
    registrySummaryOnly: true,
  } as unknown as RootDoc)
  vi.spyOn(repoModule, 'getRootHandle').mockResolvedValue(root as any)
  vi.spyOn(repoModule, 'findModelMetaHandle').mockResolvedValue(meta as any)
  vi.spyOn(repoModule, 'getRegistryShardHandles').mockResolvedValue([] as any)
  vi.spyOn(repoModule, 'getModelShardHandles').mockResolvedValue([] as any)
  return { root, meta, writeHead }
}

/** The nav menu's "create Context diagram" (OrgSwitcherMenu.createDiagram). */
function createThroughMenu(): string {
  const store = useModelStore.getState()
  const id = store.addDiagram({
    name: DEFAULT_NAME, type: 'context', objectIds: [], connectionIds: [], groupIds: [],
  } as any)
  useModelStore.getState().setCurrentDiagram(id)
  return id
}

async function diagramDocName(id: string): Promise<string | undefined> {
  const { __summaryRegistryMetasForTest } = await import('./bridge')
  const docUrl = __summaryRegistryMetasForTest().find((meta) => meta.id === id)?.docUrl
  expect(docUrl, `the registry window names a DiagramDoc for ${id}`).toBeTruthy()
  const handle = await repo.find<DiagramDoc>(docUrl as AutomergeUrl)
  return (handle.doc() as any)?.name
}

describe('a rename typed right after a creation, on the summary contract (T-SUM-1c)', () => {
  beforeEach(async () => {
    kv.clear()
    const { __resetBootCachedRootFallbackForTest } = await import('./bridge')
    __resetBootCachedRootFallbackForTest()
    const { __resetIndexReady } = await import('../modelQuery/offlineIndex')
    __resetIndexReady()
    localStorage.clear()
    vi.clearAllMocks()
    // The server knows the seeded diagram; a brand-new id is a 404 (render
    // and meta), answered after RENDER_LATENCY_MS.
    mocks.fetchDiagramRender.mockImplementation(async (id: string) => {
      if (id === SERVER_OWNED) throw new Error('offline in this suite')
      await sleep(RENDER_LATENCY_MS)
      return undefined
    })
    mocks.fetchDiagramListPage.mockResolvedValue({
      items: [diagramMeta(SERVER_OWNED, 'Owned by the server')],
      nextCursor: null,
      total: 10_000,
    })
    mocks.fetchDiagramMeta.mockImplementation(async (id: string) => {
      if (id !== SERVER_OWNED) {
        await sleep(RENDER_LATENCY_MS)
        return undefined
      }
      return {
        meta: diagramMeta(SERVER_OWNED, 'Owned by the server'),
        diagram: {
          id: SERVER_OWNED, name: 'Owned by the server', type: 'container',
          objectIds: [], connectionIds: [], groupIds: [], layouts: {},
        },
        comments: [],
        flows: [],
      }
    })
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

  it('the DiagramDoc of the renamed diagram carries the typed name, not the default', async () => {
    summaryFixture()
    const { startBridge, isRegistrySummaryOnlyActive } = await import('./bridge')
    await startBridge(DEFAULT_WORKSPACE_REF)
    expect(isRegistrySummaryOnlyActive()).toBe(true)
    useModelStore.getState().setCurrentDiagram(SERVER_OWNED)
    await settleWrites()

    const first = createThroughMenu()
    // The spec waits for the store to be ON the new diagram, then types.
    expect(useModelStore.getState().currentDiagramId).toBe(first)
    await sleep(20)
    useModelStore.getState().updateDiagram(first, { name: 'Renamed first' })
    // Fill, Enter, blur, the field checked: the next create follows at once.
    await sleep(250)
    const second = createThroughMenu()
    await settleWrites()
    await sleep(RENDER_LATENCY_MS * 2)
    await settleWrites()

    // The store and the inbox carry the typed name (they always did)…
    expect(useModelStore.getState().diagrams.find((diagram) => diagram.id === first)?.name).toBe('Renamed first')
    const { __summaryRegistryMetasForTest } = await import('./bridge')
    expect(__summaryRegistryMetasForTest().find((meta) => meta.id === first)?.name).toBe('Renamed first')
    // …and so must the DiagramDoc, whose projection names the row.
    expect(await diagramDocName(first)).toBe('Renamed first')
    expect(second).not.toBe(first)
    // Nothing is owed any more: the overlay does not outlive its carriers.
    const { __owedDiagramDocEditsForTest } = await import('./bridge')
    expect(__owedDiagramDocEditsForTest()).toEqual([])
  })

  it('an EXISTING diagram renamed during its open and left before the attach: its DiagramDoc carries the name', async () => {
    summaryFixture()
    const ownedDoc = repo.create<DiagramDoc>({
      name: 'Owned by the server', type: 'container', objectIds: [], connectionIds: [], groupIds: [],
      layouts: {}, lowerRouting: {}, comments: {}, flows: {}, checkpoints: [],
    } as unknown as DiagramDoc)
    mocks.fetchDiagramMeta.mockImplementation(async (id: string) => {
      if (id !== SERVER_OWNED) {
        await sleep(RENDER_LATENCY_MS)
        return undefined
      }
      return {
        meta: { ...diagramMeta(SERVER_OWNED, 'Owned by the server'), docUrl: ownedDoc.url },
        diagram: {
          id: SERVER_OWNED, name: 'Owned by the server', type: 'container',
          objectIds: [], connectionIds: [], groupIds: [], layouts: {},
        },
        comments: [],
        flows: [],
      }
    })
    // The server's render of the existing diagram is slow too: its open
    // resolves the document and waits for the paint.
    mocks.fetchDiagramRender.mockImplementation(async () => {
      await sleep(RENDER_LATENCY_MS)
      return undefined
    })
    const { startBridge, __owedDiagramDocEditsForTest } = await import('./bridge')
    await startBridge(DEFAULT_WORKSPACE_REF)
    createThroughMenu()
    await sleep(RENDER_LATENCY_MS * 2)
    await settleWrites()
    expect(useModelStore.getState().diagrams.some((diagram) => diagram.id === SERVER_OWNED)).toBe(true)

    useModelStore.getState().setCurrentDiagram(SERVER_OWNED)
    await sleep(60)
    useModelStore.getState().updateDiagram(SERVER_OWNED, { name: 'Renamed owned' })
    await sleep(200)
    createThroughMenu()
    await settleWrites()
    await sleep(RENDER_LATENCY_MS * 2)
    await settleWrites()

    expect((ownedDoc.doc() as any).name).toBe('Renamed owned')
    expect(__owedDiagramDocEditsForTest()).toEqual([])
  })

  it('the open\'s projection does not put the default name back over a rename typed just before it lands', async () => {
    summaryFixture()
    const { startBridge, getActiveDiagramHandle } = await import('./bridge')
    await startBridge(DEFAULT_WORKSPACE_REF)
    useModelStore.getState().setCurrentDiagram(SERVER_OWNED)
    await settleWrites()

    const first = createThroughMenu()
    // Typed inside the write debounce of the open's projection: the window
    // meta still says the default name when the render (a 404) lands.
    await sleep(RENDER_LATENCY_MS - 60)
    useModelStore.getState().updateDiagram(first, { name: 'Typed before the paint' })
    const shown: string[] = []
    const unsubscribe = useModelStore.subscribe((state) => {
      const name = state.diagrams.find((diagram) => diagram.id === first)?.name
      if (name !== undefined && shown[shown.length - 1] !== name) shown.push(name)
    })
    try {
      await vi.waitFor(() => expect(getActiveDiagramHandle()).not.toBeNull(), { timeout: 3_000 })
      await settleWrites()
    } finally {
      unsubscribe()
    }
    // The field never fell back…
    expect(shown.join(' > ')).not.toContain(DEFAULT_NAME)
    expect(useModelStore.getState().diagrams.find((diagram) => diagram.id === first)?.name).toBe('Typed before the paint')
    // …and the attached DiagramDoc holds the name.
    expect((getActiveDiagramHandle()!.doc() as any).name).toBe('Typed before the paint')
    expect(await diagramDocName(first)).toBe('Typed before the paint')
    const { __owedDiagramDocEditsForTest } = await import('./bridge')
    expect(__owedDiagramDocEditsForTest()).toEqual([])
  })

  it('while its document\'s local save is still pending, a renamed diagram left for the next one keeps its name on screen', async () => {
    summaryFixture()
    const { startBridge, __owedDiagramDocEditsForTest } = await import('./bridge')
    await startBridge(DEFAULT_WORKSPACE_REF)
    useModelStore.getState().setCurrentDiagram(SERVER_OWNED)
    await settleWrites()
    // The create→flush→publish gate held: the new DiagramDoc's local save
    // takes longer than the rename and the next open (a loaded IndexedDB).
    const realFlush = repo.flush.bind(repo)
    vi.spyOn(repo, 'flush').mockImplementation(async (ids?: any) => {
      await sleep(RENDER_LATENCY_MS * 3)
      return realFlush(ids)
    })
    const first = createThroughMenu()
    await sleep(20)
    useModelStore.getState().updateDiagram(first, { name: 'Renamed behind the gate' })
    await sleep(250)
    const shown: string[] = []
    const unsubscribe = useModelStore.subscribe((state) => {
      const name = state.diagrams.find((diagram) => diagram.id === first)?.name
      if (name !== undefined && shown[shown.length - 1] !== name) shown.push(name)
    })
    try {
      createThroughMenu()
      await sleep(RENDER_LATENCY_MS * 5)
      await settleWrites()
    } finally {
      unsubscribe()
    }
    expect(shown.join(' > ')).not.toContain(DEFAULT_NAME)
    expect(useModelStore.getState().diagrams.find((diagram) => diagram.id === first)?.name).toBe('Renamed behind the gate')
    expect(await diagramDocName(first)).toBe('Renamed behind the gate')
    expect(__owedDiagramDocEditsForTest()).toEqual([])
  })

  it('a diagram renamed while it is NOT the active one (the Diagrams list) gets the name in its DiagramDoc', async () => {
    summaryFixture()
    const { startBridge, getActiveDiagramHandle, __owedDiagramDocEditsForTest } = await import('./bridge')
    await startBridge(DEFAULT_WORKSPACE_REF)
    useModelStore.getState().setCurrentDiagram(SERVER_OWNED)
    await settleWrites()
    const first = createThroughMenu()
    await vi.waitFor(() => expect(getActiveDiagramHandle()).not.toBeNull(), { timeout: 3_000 })
    await settleWrites()
    createThroughMenu()
    await sleep(RENDER_LATENCY_MS * 2)
    await settleWrites()

    useModelStore.getState().updateDiagram(first, { name: 'Renamed from the list' })
    await settleWrites()
    expect(await diagramDocName(first)).toBe('Renamed from the list')
    expect(__owedDiagramDocEditsForTest()).toEqual([])
  })

  it('a rename of the ATTACHED diagram still reaches its DiagramDoc (control)', async () => {
    summaryFixture()
    const { startBridge, getActiveDiagramHandle } = await import('./bridge')
    await startBridge(DEFAULT_WORKSPACE_REF)
    useModelStore.getState().setCurrentDiagram(SERVER_OWNED)
    await settleWrites()

    const first = createThroughMenu()
    await vi.waitFor(() => expect(getActiveDiagramHandle()).not.toBeNull(), { timeout: 3_000 })
    await settleWrites()
    useModelStore.getState().updateDiagram(first, { name: 'Renamed once open' })
    await settleWrites()
    createThroughMenu()
    await settleWrites()
    expect(await diagramDocName(first)).toBe('Renamed once open')
  })
})
