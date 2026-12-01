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
 * T-SUM-1c, the independent review's findings, each as the probe that
 * showed it on the first version of the fix: a late write yields to a NEWER edit made elsewhere (B1, the recency
 * rule), a failed resolution is asked again on its own and the debt survives
 * a reload (B2), a previous session's late request does not end this one's
 * (I1), a bulk edit resolves its documents a few at a time (I2), the share
 * lease is given back (M8). Fixture: the bridgeSummaryViewWrite.test.ts
 * summary workspace with a server-owned diagram that has a DiagramDoc.
 */

// @vitest-environment jsdom

/* eslint-disable @typescript-eslint/no-explicit-any */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as repoModule from './repo'
import { repo, activeDocumentShare } from './repo'
import { DEFAULT_WORKSPACE_REF } from './workspace'
import { OVERLAY_WRITE_HEAD_VERSION } from './overlayWriteHead'
import { useModelStore } from '../../stores/modelStore'
import { useAutomergeStatus } from '../../stores/automergeStatusStore'
import type { DiagramDoc, ModelMeta, RegistryShard, RootDoc } from './types'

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

const OWNED = 'dg-server-owned'
const DEFAULT_NAME = 'New Context diagram'
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
async function settleWrites(): Promise<void> {
  await sleep(300); await sleep(0); await sleep(100); await sleep(0)
}

function diagramMeta(id: string, name: string, docUrl = '') {
  return { id, name, type: 'container', docUrl, objectIds: [], connectionIds: [], groupIds: [] }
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
    modelUrl: '', modelMetaUrl: meta.url, shardUrls: [registryBase.url],
    registryWriteUrl: writeHead.url, registrySummaryOnly: true,
  } as unknown as RootDoc)
  vi.spyOn(repoModule, 'getRootHandle').mockResolvedValue(root as any)
  vi.spyOn(repoModule, 'findModelMetaHandle').mockResolvedValue(meta as any)
  vi.spyOn(repoModule, 'getRegistryShardHandles').mockResolvedValue([] as any)
  vi.spyOn(repoModule, 'getModelShardHandles').mockResolvedValue([] as any)
  const ownedDoc = repo.create<DiagramDoc>({
    name: 'Owned by the server', type: 'container', objectIds: [], connectionIds: [], groupIds: [],
    layouts: {}, lowerRouting: {}, comments: {}, flows: {}, checkpoints: [],
  } as unknown as DiagramDoc)
  mocks.fetchDiagramMeta.mockImplementation(async (id: string) => {
    if (id !== OWNED) { await sleep(50); return undefined }
    return {
      meta: diagramMeta(OWNED, 'Owned by the server', ownedDoc.url),
      diagram: { id: OWNED, name: 'Owned by the server', type: 'container', objectIds: [], connectionIds: [], groupIds: [], layouts: {} },
      comments: [], flows: [],
    }
  })
  return { ownedDoc }
}

function createThroughMenu(): string {
  const id = useModelStore.getState().addDiagram({
    name: DEFAULT_NAME, type: 'context', objectIds: [], connectionIds: [], groupIds: [],
  } as any)
  useModelStore.getState().setCurrentDiagram(id)
  return id
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

/** Open OWNED (attach), then leave it for a fresh diagram. */
async function openOwnedThenLeave(): Promise<void> {
  const { getActiveDiagramHandle } = await import('./bridge')
  useModelStore.getState().setCurrentDiagram(OWNED)
  await vi.waitFor(() => expect(getActiveDiagramHandle()).not.toBeNull(), { timeout: 3_000 })
  await settleWrites()
  createThroughMenu()
  await sleep(200)
  await settleWrites()
}

describe('owed DiagramDoc edits, the review\'s cases (T-SUM-1c)', () => {
  beforeEach(async () => {
    kv.clear()
    const { __resetBootCachedRootFallbackForTest } = await import('./bridge')
    __resetBootCachedRootFallbackForTest()
    const { __resetIndexReady } = await import('../modelQuery/offlineIndex')
    __resetIndexReady()
    localStorage.clear()
    vi.clearAllMocks()
    mocks.fetchDiagramRender.mockImplementation(async () => { await sleep(50); return undefined })
    mocks.fetchDiagramListPage.mockResolvedValue({ items: [diagramMeta(OWNED, 'Owned by the server')], nextCursor: null, total: 10 })
    useModelStore.setState({
      objects: [], connections: [], groups: [], domains: [], tags: [],
      diagrams: [], comments: [], flows: [], decisionRecords: [],
      currentDiagramId: null, selectedItems: [], workspaceReadOnly: false,
      pendingDeletedObjectIds: [], pendingDeletedConnectionIds: [],
      pendingDeletedGroupIds: [], pendingDeletedDiagramIds: [], deletedDiagramIds: [],
    })
    useAutomergeStatus.setState({
      status: 'connecting', ready: false, visualReady: false, editReady: false,
      projectedWorkspace: null, error: null, bootFallbackActive: false, workspaceContractStale: false,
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

  it('B1 recency: a rename written when its document resolves LATE yields to a newer rename made elsewhere', async () => {
    const { ownedDoc } = summaryFixture()
    const { startBridge, __owedDiagramDocEditsForTest } = await import('./bridge')
    await startBridge(DEFAULT_WORKSPACE_REF)
    await openOwnedThenLeave()
    const real = repoModule.findDiagramHandle
    const gate = deferred<any>()
    vi.spyOn(repoModule, 'findDiagramHandle').mockImplementation(((url: string, role?: string) => (
      role === 'owed-diagram-edit' ? gate.promise : real(url, role)
    )) as any)
    // t1: renamed from the list (not the active diagram), its document not resolvable yet.
    useModelStore.getState().updateDiagram(OWNED, { name: 'A older' })
    await settleWrites()
    expect(__owedDiagramDocEditsForTest()).toContain(OWNED)
    // t2 > t1, in a later second (Automerge change times are whole seconds):
    // a colleague renames it, and the change reaches this copy.
    await sleep(1_100)
    ownedDoc.change((doc: any) => { doc.name = 'B newer' })
    gate.resolve(ownedDoc)
    await settleWrites()
    expect((ownedDoc.doc() as any).name).toBe('B newer')
    // The yielded edit is no longer owed: no overlay keeps it over the
    // newer name at the next projection.
    expect(__owedDiagramDocEditsForTest()).toEqual([])
  }, 20_000)

  it('B1 control: a late write over an OLDER value it never saw is written (the stale copy does not win)', async () => {
    const { ownedDoc } = summaryFixture()
    const { startBridge } = await import('./bridge')
    await startBridge(DEFAULT_WORKSPACE_REF)
    await openOwnedThenLeave()
    // The copy holds a value set BEFORE the edit that the store never showed.
    ownedDoc.change((doc: any) => { doc.name = 'Older, unseen' })
    await sleep(1_100)
    const real = repoModule.findDiagramHandle
    const gate = deferred<any>()
    vi.spyOn(repoModule, 'findDiagramHandle').mockImplementation(((url: string, role?: string) => (
      role === 'owed-diagram-edit' ? gate.promise : real(url, role)
    )) as any)
    useModelStore.getState().updateDiagram(OWNED, { name: 'Typed after it' })
    await settleWrites()
    gate.resolve(ownedDoc)
    await settleWrites()
    expect((ownedDoc.doc() as any).name).toBe('Typed after it')
  }, 20_000)

  it('B2 retry: a failed resolution is asked again on its own, without another edit', async () => {
    const { ownedDoc } = summaryFixture()
    const { startBridge, __owedDiagramDocEditsForTest } = await import('./bridge')
    await startBridge(DEFAULT_WORKSPACE_REF)
    await openOwnedThenLeave()
    const real = repoModule.findDiagramHandle
    let owedCalls = 0
    let fail = true
    vi.spyOn(repoModule, 'findDiagramHandle').mockImplementation(((url: string, role?: string) => {
      if (role === 'owed-diagram-edit') {
        owedCalls += 1
        if (fail) return Promise.reject(new Error('offline'))
      }
      return real(url, role)
    }) as any)
    useModelStore.getState().updateDiagram(OWNED, { name: 'Typed offline' })
    await settleWrites()
    fail = false // the server is back
    await sleep(3_000)
    expect(owedCalls).toBeGreaterThanOrEqual(2)
    expect((ownedDoc.doc() as any).name).toBe('Typed offline')
    expect(__owedDiagramDocEditsForTest()).toEqual([])
  }, 20_000)

  it('B2 reload: an edit still owed when the session ends is read back and written by the next one', async () => {
    const { ownedDoc } = summaryFixture()
    const { startBridge, stopBridge, __owedDiagramDocEditsForTest } = await import('./bridge')
    await startBridge(DEFAULT_WORKSPACE_REF)
    await openOwnedThenLeave()
    const real = repoModule.findDiagramHandle
    let fail = true
    vi.spyOn(repoModule, 'findDiagramHandle').mockImplementation(((url: string, role?: string) => {
      if (role === 'owed-diagram-edit' && fail) return Promise.reject(new Error('offline'))
      return real(url, role)
    }) as any)
    useModelStore.getState().updateDiagram(OWNED, { name: 'Typed before the reload' })
    await settleWrites()
    expect(__owedDiagramDocEditsForTest()).toContain(OWNED)
    // The page goes away before the document could be reached.
    stopBridge()
    expect((ownedDoc.doc() as any).name).toBe('Owned by the server')
    fail = false
    await startBridge(DEFAULT_WORKSPACE_REF)
    // The next session learns the diagram's document when it opens it.
    useModelStore.getState().setCurrentDiagram(OWNED)
    await vi.waitFor(() => expect((ownedDoc.doc() as any).name).toBe('Typed before the reload'), { timeout: 8_000 })
  }, 20_000)

  it('I1 sessions: a previous session\'s late request does not end the new session\'s lease or in-flight marker', async () => {
    const { ownedDoc } = summaryFixture()
    const { startBridge, stopBridge } = await import('./bridge')
    await startBridge(DEFAULT_WORKSPACE_REF)
    await openOwnedThenLeave()
    const real = repoModule.findDiagramHandle
    const gates: Array<ReturnType<typeof deferred<any>>> = []
    vi.spyOn(repoModule, 'findDiagramHandle').mockImplementation(((url: string, role?: string) => {
      if (role === 'owed-diagram-edit') {
        repoModule.prepareDocumentRequest(url as any, role)
        const gate = deferred<any>()
        gates.push(gate)
        return gate.promise
      }
      return real(url, role)
    }) as any)
    useModelStore.getState().updateDiagram(OWNED, { name: 'Session one' })
    await settleWrites()
    expect(gates.length).toBe(1)
    stopBridge()
    await startBridge(DEFAULT_WORKSPACE_REF)
    await openOwnedThenLeave()
    useModelStore.getState().updateDiagram(OWNED, { name: 'Session two' })
    await settleWrites()
    const before = activeDocumentShare.snapshot().byRole['owed-diagram-edit'] ?? 0
    const gatesBefore = gates.length
    // The first session's request settles now.
    gates[0].reject(new Error('late'))
    await sleep(10)
    const after = activeDocumentShare.snapshot().byRole['owed-diagram-edit'] ?? 0
    // Another flush: the marker still stands, no duplicate resolution starts.
    useModelStore.getState().updateDiagram(OWNED, { description: 'poke' })
    await settleWrites()
    const gatesAfterPoke = gates.length
    for (const gate of gates.slice(1)) gate.resolve(ownedDoc)
    await settleWrites()
    expect(before).toBe(1)
    expect(after).toBe(before)
    expect(gatesAfterPoke).toBe(gatesBefore)
  }, 20_000)

  it('lease: the owed-edit lease is given back once the document is written', async () => {
    const { ownedDoc } = summaryFixture()
    const { startBridge, __owedDiagramDocEditsForTest } = await import('./bridge')
    await startBridge(DEFAULT_WORKSPACE_REF)
    await openOwnedThenLeave()
    useModelStore.getState().updateDiagram(OWNED, { name: 'Leased' })
    await settleWrites()
    expect((ownedDoc.doc() as any).name).toBe('Leased')
    expect(__owedDiagramDocEditsForTest()).toEqual([])
    expect(activeDocumentShare.snapshot().byRole['owed-diagram-edit'] ?? 0).toBe(0)
  })

  it('I2 fan-out: one bulk scalar edit resolves its documents at most four at a time, and every one gets it', async () => {
    summaryFixture()
    const { startBridge } = await import('./bridge')
    await startBridge(DEFAULT_WORKSPACE_REF)
    const ids: string[] = []
    for (let i = 0; i < 12; i += 1) {
      ids.push(createThroughMenu())
      await sleep(30)
    }
    await sleep(500)
    await settleWrites()
    await settleWrites()
    const real = repoModule.findDiagramHandle
    let inFlight = 0
    let peak = 0
    vi.spyOn(repoModule, 'findDiagramHandle').mockImplementation((async (url: string, role?: string) => {
      if (role !== 'owed-diagram-edit') return real(url, role)
      inFlight += 1; peak = Math.max(peak, inFlight)
      try { await sleep(200); return await real(url, role) } finally { inFlight -= 1 }
    }) as any)
    // A bulk store edit touching a scalar field of every diagram (deleteDomain's shape).
    const state = useModelStore.getState()
    useModelStore.setState({ diagrams: state.diagrams.map((diagram) => ({ ...diagram, description: 'bulk' })) })
    await settleWrites()
    const { __owedDiagramDocEditsForTest } = await import('./bridge')
    await vi.waitFor(() => expect(__owedDiagramDocEditsForTest()).toEqual([]), { timeout: 8_000 })
    expect(peak).toBeGreaterThan(1)
    expect(peak).toBeLessThanOrEqual(4)
    for (const id of ids) {
      const { __summaryRegistryMetasForTest } = await import('./bridge')
      const docUrl = __summaryRegistryMetasForTest().find((meta) => meta.id === id)?.docUrl
      const handle = await repo.find<DiagramDoc>(docUrl as any)
      expect((handle.doc() as any).description, `the document of ${id}`).toBe('bulk')
    }
  }, 30_000)

  it('N2 reopen: an owed OLDER rename yields to a NEWER one when the diagram is reopened and edited', async () => {
    const { ownedDoc } = summaryFixture()
    const { startBridge, getActiveDiagramHandle, __owedDiagramDocEditsForTest } = await import('./bridge')
    await startBridge(DEFAULT_WORKSPACE_REF)
    await openOwnedThenLeave()
    const real = repoModule.findDiagramHandle
    vi.spyOn(repoModule, 'findDiagramHandle').mockImplementation(((url: string, role?: string) => (
      role === 'owed-diagram-edit' ? Promise.reject(new Error('in backoff / unreachable')) : real(url, role)
    )) as any)
    useModelStore.getState().updateDiagram(OWNED, { name: 'A older' })
    await settleWrites()
    await sleep(1_100)
    ownedDoc.change((doc: any) => { doc.name = 'B newer' })
    // Reopened: its open resolves the document under the active role.
    useModelStore.getState().setCurrentDiagram(OWNED)
    await vi.waitFor(() => expect(getActiveDiagramHandle()?.documentId).toBe(ownedDoc.documentId), { timeout: 3_000 })
    await settleWrites()
    const shown = useModelStore.getState().diagrams.find((d) => d.id === OWNED)?.name
    // Any later edit of the open diagram (its description).
    useModelStore.getState().updateDiagram(OWNED, { description: 'unrelated edit' })
    await settleWrites()
    expect(shown).toBe('B newer')
    expect((ownedDoc.doc() as any).name).toBe('B newer')
    expect(__owedDiagramDocEditsForTest()).toEqual([])
  }, 20_000)

  it('N2 reopen control: an owed rename NEWER than the document\'s value is written at the reopen', async () => {
    const { ownedDoc } = summaryFixture()
    const { startBridge, getActiveDiagramHandle } = await import('./bridge')
    await startBridge(DEFAULT_WORKSPACE_REF)
    await openOwnedThenLeave()
    ownedDoc.change((doc: any) => { doc.name = 'Older, elsewhere' })
    await sleep(1_100)
    const real = repoModule.findDiagramHandle
    vi.spyOn(repoModule, 'findDiagramHandle').mockImplementation(((url: string, role?: string) => (
      role === 'owed-diagram-edit' ? Promise.reject(new Error('unreachable')) : real(url, role)
    )) as any)
    useModelStore.getState().updateDiagram(OWNED, { name: 'Mine, newer' })
    await settleWrites()
    useModelStore.getState().setCurrentDiagram(OWNED)
    await vi.waitFor(() => expect(getActiveDiagramHandle()?.documentId).toBe(ownedDoc.documentId), { timeout: 3_000 })
    await settleWrites()
    expect((ownedDoc.doc() as any).name).toBe('Mine, newer')
  }, 20_000)

  it('N2 reload: a debt read back at boot yields to a rename made after it, at the reopen', async () => {
    const { ownedDoc } = summaryFixture()
    const { startBridge, stopBridge, getActiveDiagramHandle } = await import('./bridge')
    await startBridge(DEFAULT_WORKSPACE_REF)
    await openOwnedThenLeave()
    const real = repoModule.findDiagramHandle
    vi.spyOn(repoModule, 'findDiagramHandle').mockImplementation(((url: string, role?: string) => (
      role === 'owed-diagram-edit' ? Promise.reject(new Error('unreachable')) : real(url, role)
    )) as any)
    useModelStore.getState().updateDiagram(OWNED, { name: 'Typed days ago' })
    await settleWrites()
    stopBridge()
    await sleep(1_100)
    ownedDoc.change((doc: any) => { doc.name = 'Colleague, later' })
    await startBridge(DEFAULT_WORKSPACE_REF)
    useModelStore.getState().setCurrentDiagram(OWNED)
    await vi.waitFor(() => expect(getActiveDiagramHandle()?.documentId).toBe(ownedDoc.documentId), { timeout: 5_000 })
    await settleWrites()
    useModelStore.getState().updateDiagram(OWNED, { description: 'unrelated edit' })
    await settleWrites()
    expect((ownedDoc.doc() as any).name).toBe('Colleague, later')
  }, 20_000)

  it('R1 hop at attach: an attach the epoch hop held off still arbitrates the owed edit at the next write pass', async () => {
    const { ownedDoc } = summaryFixture()
    const { startBridge, getActiveDiagramHandle, __pauseWritesAsByHopForTest } = await import('./bridge')
    await startBridge(DEFAULT_WORKSPACE_REF)
    await openOwnedThenLeave()
    const real = repoModule.findDiagramHandle
    vi.spyOn(repoModule, 'findDiagramHandle').mockImplementation(((url: string, role?: string) => (
      role === 'owed-diagram-edit' ? Promise.reject(new Error('unreachable')) : real(url, role)
    )) as any)
    useModelStore.getState().updateDiagram(OWNED, { name: 'A older' })
    await settleWrites()
    await sleep(1_100)
    ownedDoc.change((doc: any) => { doc.name = 'B newer' })
    __pauseWritesAsByHopForTest(true)
    useModelStore.getState().setCurrentDiagram(OWNED)
    await vi.waitFor(() => expect(getActiveDiagramHandle()?.documentId).toBe(ownedDoc.documentId), { timeout: 3_000 })
    await sleep(200)
    __pauseWritesAsByHopForTest(false)
    useModelStore.getState().updateDiagram(OWNED, { description: 'unrelated edit' })
    await settleWrites()
    expect((ownedDoc.doc() as any).name).toBe('B newer')
  }, 20_000)

  it('N1 hop: a resolution settling while the epoch hop holds the writes does not re-drain in a loop, and lands after it', async () => {
    const { ownedDoc } = summaryFixture()
    const { startBridge, __pauseWritesAsByHopForTest, __owedDiagramDocEditsForTest } = await import('./bridge')
    await startBridge(DEFAULT_WORKSPACE_REF)
    await openOwnedThenLeave()
    const real = repoModule.findDiagramHandle
    const gate = deferred<void>()
    let owedCalls = 0
    vi.spyOn(repoModule, 'findDiagramHandle').mockImplementation((async (url: string, role?: string) => {
      if (role === 'owed-diagram-edit') {
        owedCalls += 1
        if (owedCalls === 1) await gate.promise
        // A loop must not starve the runner: park the 50th.
        if (owedCalls >= 50) return new Promise(() => undefined)
      }
      return real(url, role)
    }) as any)
    useModelStore.getState().updateDiagram(OWNED, { name: 'During hop' })
    await settleWrites()
    __pauseWritesAsByHopForTest(true)
    const callsAtPause = owedCalls
    gate.resolve()
    await sleep(500)
    const callsDuringHop = owedCalls - callsAtPause
    __pauseWritesAsByHopForTest(false)
    expect(callsDuringHop).toBeLessThanOrEqual(1)
    // After the hop, the retry writes it.
    await vi.waitFor(() => expect((ownedDoc.doc() as any).name).toBe('During hop'), { timeout: 8_000 })
    expect(__owedDiagramDocEditsForTest()).toEqual([])
  }, 20_000)

  it('B2 stop: an edit owed when the page goes away inside the persistence debounce is still stored', async () => {
    summaryFixture()
    const { startBridge, stopBridge } = await import('./bridge')
    await startBridge(DEFAULT_WORKSPACE_REF)
    await openOwnedThenLeave()
    const real = repoModule.findDiagramHandle
    vi.spyOn(repoModule, 'findDiagramHandle').mockImplementation(((url: string, role?: string) => (
      role === 'owed-diagram-edit' ? new Promise(() => undefined) : real(url, role)
    )) as any)
    useModelStore.getState().updateDiagram(OWNED, { name: 'Typed just before leaving' })
    // Gone before the 250 ms debounce of the persisted mirror.
    stopBridge()
    await sleep(50)
    const stored = kv.get('owed-diagram-doc-edits:v1') as Record<string, Record<string, { value?: string }>> | undefined
    expect(stored?.[OWNED]?.name?.value).toBe('Typed just before leaving')
  }, 20_000)

  it('I3: a debt this browser could not place for a week is given up (memory and storage)', async () => {
    summaryFixture()
    const weekAndADay = 8 * 24 * 60 * 60_000
    kv.set('owed-diagram-doc-edits:v1', {
      'dg-not-in-window': { name: { value: 'Ghost', from: 'Old', at: Date.now() - weekAndADay } },
      'dg-recent': { name: { value: 'Recent', from: 'Old', at: Date.now() - 60_000 } },
    })
    const bridge = await import('./bridge')
    await bridge.startBridge(DEFAULT_WORKSPACE_REF)
    await vi.waitFor(() => expect(bridge.__owedDiagramDocEditsForTest()).toEqual(['dg-recent']), { timeout: 8_000 })
    await vi.waitFor(() => expect(Object.keys(kv.get('owed-diagram-doc-edits:v1') as object)).toEqual(['dg-recent']), { timeout: 3_000 })
  }, 20_000)
})
