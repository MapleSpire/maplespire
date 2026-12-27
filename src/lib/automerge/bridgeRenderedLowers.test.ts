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
 * The derived connections a render brings to the store stay there when the
 * canvas re-derives the open diagram (its effect on every diagram change), and
 * go when a later render no longer has them — through the REAL bridge.
 *
 * Measured 2026-12-24 on an isolated stack (pret.dsl): FSContainers opened with
 * 8 direct + 7 derived, fell to 8 + 0 within 70 ms and came back at ~2.5 s;
 * offline it never came back.
 *
 * Fixture: the summary workspace of bridgeOfflineBoot.test.ts (a summary root
 * forces boot-from-server whatever the build flags say). It is the way in to
 * the windowed bridge, not a claim about summary workspaces: the real server
 * computes no derived connection for a static baseline (server/src/index.ts,
 * `computeLowerConnections: !staticReadModel`).
 */

// @vitest-environment jsdom

/* eslint-disable @typescript-eslint/no-explicit-any */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as repoModule from './repo'
import { repo } from './repo'
import { DEFAULT_WORKSPACE_REF, workspaceRefKey } from './workspace'
import { OVERLAY_WRITE_HEAD_VERSION } from './overlayWriteHead'
import { useModelStore } from '../../stores/modelStore'
import { useAutomergeStatus } from '../../stores/automergeStatusStore'
import { renderedLowersOf } from '../diagrams/renderedLowers'
import type { Connection } from '../../types'
import type { ModelMeta, RegistryShard, RootDoc } from './types'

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
  readCachedDiagramRender: vi.fn(),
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
  readCachedDiagramRender: mocks.readCachedDiagramRender,
}))

const DIAGRAM = 'dg-context'
const OTHER = 'dg-other'
const LOWER = 'lower:customer→shop'
const LOWER2 = 'lower:shop→stripe'
const LOWER3 = 'lower:customer→stripe'

function shape(id: string) {
  return {
    id, type: 'system', name: id,
    position: { x: 0, y: 0 }, size: { width: 200, height: 100 },
    tagAssignments: {}, tagOrder: [], properties: {},
    scope: 'internal', status: 'live',
  }
}

const lower = (id: string): Connection => {
  const [fromId, toId] = id.slice('lower:'.length).split('→')
  return { id, fromId, toId, kind: 'lower', type: 'dashed', label: '' }
}

/** What the server answers: the shapes, and the roll-ups it computed over a
 * model this client never receives. */
let generation = 1
const render = (...lowers: string[]) => ({
  projectionGeneration: generation++,
  objects: ['customer', 'shop', 'stripe'].map(shape),
  connections: lowers.map(lower),
  groups: [],
})

const diagramMeta = (id: string) => ({
  id, name: id, type: 'context', docUrl: '', objectIds: ['customer', 'shop', 'stripe'], connectionIds: [], groupIds: [],
})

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
}

function resetStores(): void {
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
}

const store = () => useModelStore.getState()
/** The pairs the last render brought, as the ids they are drawn with. */
const noted = (id: string) => renderedLowersOf(id).map(({ fromId, toId }) => `lower:${fromId}→${toId}`)
const drawn = () => store().diagrams.find((d) => d.id === DIAGRAM)?.connectionIds
/** The canvas's own call (CanvasView, "Sync lower connections whenever the current diagram changes"). */
const canvasRederives = () => store().syncLowerConnections(DIAGRAM)
const project = () => (window as any).__projectActive() as Promise<void>

describe('derived connections under boot-from-server', () => {
  beforeEach(async () => {
    kv.clear()
    const { pendingEntityIntents } = await import('./entityIntents')
    pendingEntityIntents.__forgetInMemoryForTest(workspaceRefKey(DEFAULT_WORKSPACE_REF))
    const { __resetBootCachedRootFallbackForTest } = await import('./bridge')
    __resetBootCachedRootFallbackForTest()
    localStorage.clear()
    vi.clearAllMocks()
    mocks.fetchDiagramRender.mockImplementation(async () => render(LOWER, LOWER2))
    mocks.readCachedDiagramRender.mockResolvedValue(undefined)
    mocks.fetchDiagramListPage.mockResolvedValue({ items: [diagramMeta(DIAGRAM)], nextCursor: null, total: 1 })
    mocks.fetchDiagramMeta.mockImplementation(async (id: string) => ({
      meta: diagramMeta(id), diagram: { ...diagramMeta(id), layouts: {} }, comments: [], flows: [],
    }))
    resetStores()
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    vi.spyOn(console, 'info').mockImplementation(() => undefined)
    vi.spyOn(repoModule, 'routeWorkspaceNetwork').mockResolvedValue(undefined)
    vi.spyOn(repoModule, 'cachedRootUrlFor').mockReturnValue(null)
    vi.spyOn(repoModule, 'lastAttemptedRootUrlFor').mockReturnValue(null)
    summaryFixture()
    const { startBridge, isBootFromServerActive } = await import('./bridge')
    await startBridge(DEFAULT_WORKSPACE_REF)
    await vi.waitFor(() => expect(drawn()).toEqual([LOWER, LOWER2]), { timeout: 3_000 })
    expect(isBootFromServerActive()).toBe(true) // void-run guard
  })

  afterEach(async () => {
    const { stopBridge } = await import('./bridge')
    stopBridge()
    vi.restoreAllMocks()
    localStorage.clear()
    kv.clear()
  })

  it('stay when the canvas re-derives the diagram it just opened', () => {
    const before = store()
    canvasRederives()
    expect(drawn()).toEqual([LOWER, LOWER2])
    expect(store().diagrams, 'opening is not an edit').toBe(before.diagrams)
  })

  it('a render without one removes it, and re-deriving does not bring it back', async () => {
    mocks.fetchDiagramRender.mockImplementation(async () => render(LOWER2))
    await project()
    canvasRederives()
    expect(drawn()).toEqual([LOWER2])
    expect(store().connections.map((c) => c.id)).toEqual([LOWER2])
  })

  it('stay when the render comes from the offline copy', async () => {
    mocks.fetchDiagramRender.mockRejectedValue(new TypeError('Failed to fetch'))
    mocks.readCachedDiagramRender.mockResolvedValue(render(LOWER2))
    await project()
    canvasRederives()
    expect(drawn()).toEqual([LOWER2])
  })

  it('a render that arrives after the user left does not speak for the store', async () => {
    let answer: (value: unknown) => void = () => undefined
    mocks.fetchDiagramRender.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve }))
    const late = project()
    mocks.fetchDiagramRender.mockImplementation(async () => render(LOWER2))
    store().setCurrentDiagram(OTHER)
    await vi.waitFor(() => expect(noted(OTHER)).toEqual([LOWER2]), { timeout: 3_000 })
    answer(render(LOWER))
    await late
    expect(noted(OTHER)).toEqual([LOWER2])
    expect(noted(DIAGRAM)).toEqual([])
  })

  it('an older render of the SAME diagram that lands last does not speak for the store', async () => {
    let answer: (value: unknown) => void = () => undefined
    mocks.fetchDiagramRender.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve }))
    const late = project()
    mocks.fetchDiagramRender.mockImplementation(async () => render(LOWER2, LOWER3))
    await project()
    answer(render(LOWER))
    await late
    canvasRederives()
    expect(drawn()).toEqual([LOWER2, LOWER3])
  })

  it('a subscriber that re-derives from inside the projection finds the new ones', async () => {
    mocks.fetchDiagramRender.mockImplementation(async () => render(LOWER2))
    let updates = 0
    const unsubscribe = useModelStore.subscribe(() => { if (updates++ === 0) canvasRederives() })
    await project()
    unsubscribe()
    expect(updates).toBeGreaterThan(0)
    expect(drawn()).toEqual([LOWER2])
  })

  it('a direct connection of the render is not taken for a derived one', async () => {
    mocks.fetchDiagramRender.mockImplementation(async () => {
      const answer = render(LOWER, LOWER2)
      return { ...answer, connections: [{ id: 'direct', fromId: 'customer', toId: 'stripe', type: 'solid' }, ...answer.connections] }
    })
    await project()
    canvasRederives()
    expect(drawn()).toEqual([LOWER, LOWER2])
  })

  it('with no render to be had, nothing is drawn from the previous one', async () => {
    mocks.fetchDiagramRender.mockRejectedValue(new TypeError('Failed to fetch'))
    mocks.readCachedDiagramRender.mockResolvedValue(undefined)
    await project()
    canvasRederives()
    expect(store().objects).toEqual([])
    expect(drawn()).toEqual([])
  })

  it('what the render said ends with the session', async () => {
    expect(noted(DIAGRAM)).toEqual([LOWER, LOWER2])
    const { stopBridge } = await import('./bridge')
    stopBridge()
    // Another version of the landscape has a diagram of the same id.
    expect(noted(DIAGRAM)).toEqual([])
  })
})
