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
 * QA lens, 2026-10-31: the cases bridgeRepointCarry.test.ts does not reach —
 * each one kills mutants that survive that file (see the QA report). Same
 * fixture: the REAL bridge under boot-from-server, two or three sessions on
 * one Repo and one persisted namespace.
 */

// @vitest-environment jsdom

/* eslint-disable @typescript-eslint/no-explicit-any */

import { change as automergeChange, clone as automergeClone, getHeads, merge as automergeMerge } from '@automerge/automerge'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AutomergeUrl, DocumentId, PeerId } from '@automerge/automerge-repo'
import * as repoModule from './repo'
import { repo } from './repo'
import * as durableSync from './durableSync'
import * as switchModule from './switchWorkspace'
import { DIAGRAM_COLLECTION_INTENT_KINDS, entityIntentTabId, pendingEntityIntents, SMALL_COLLECTION_INTENT_KINDS, type SerializedEntityIntent } from './entityIntents'
import { durabilityKvStore } from './durabilityNamespace'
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
import { useUIStore } from '../../stores/uiStore'
import { undoHistory } from '../history/undoHistory'
import { useAutomergeStatus } from '../../stores/automergeStatusStore'
import { useEpochOverridesStore } from '../../stores/epochOverridesStore'
import { loadRepointOverrides } from './repointOverrides'
import { apiFetch } from '../api/http'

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
const LEDGER_KEY = 'pending-durable-heads:v1'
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

async function stop(): Promise<void> {
  const { stopBridge } = await import('./bridge')
  stopBridge()
  await settleWrites()
  resetStores()
}

describe('repoint carry — the cases the first battery could not reach (QA lens)', () => {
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

  // ---- Groups: dropped projections and merged writes ----
  const groupOf = (g: string) => useModelStore.getState().groups.find((x) => x.id === g)

  /** Holds ModelMeta change delivery so no refresh projection reaches the store. */
  function holdMeta(v1: any) {
    const state = { gate: false, held: [] as Array<() => void> }
    const realOn = v1.meta.on.bind(v1.meta)
    vi.spyOn(v1.meta, 'on').mockImplementation(((event: string, fn: (...args: any[]) => void) =>
      realOn(event as any, (event === 'change'
        ? (...args: any[]) => { if (state.gate) state.held.push(() => fn(...args)); else fn(...args) }
        : fn) as any)) as any)
    return state
  }

  for (const guard of ['out-of-order', 'diagram'] as const) {
    it(`${guard} guard: a dropped projection does not move a STAGED group's base onto a colleague colour the store never got`, async () => {
      const v1 = versionGraph()
      const hold = holdMeta(v1)
      await boot(v1, 'V1')
      const g = useModelStore.getState().addGroup({ name: 'Zone', color: '#336699', objectIds: [] } as any)
      await vi.waitFor(() => expect(read(v1.meta).groups?.[g]?.name).toBe('Zone'), { timeout: 5_000 })
      useModelStore.setState({ currentDiagramId: 'd1' } as any)
      await settleWrites()
      const empty = { projectionGeneration: 1, objects: [], connections: [], groups: [] }
      let releaseOlder: (value: unknown) => void = () => undefined
      reads.fetchDiagramRender.mockReset()
      reads.fetchDiagramRender
        .mockImplementationOnce(() => new Promise((resolve) => { releaseOlder = resolve }))
        .mockResolvedValue(empty)
      const older = (window as any).__projectActive('d1')
      if (guard === 'out-of-order') await (window as any).__projectActive('d1')
      else {
        useModelStore.setState({ currentDiagramId: 'd2' } as any)
        await settleWrites()
      }
      hold.gate = true
      // This tab types the name (staged, unwritten); a colleague changes the colour.
      useModelStore.getState().updateGroup(g, { name: 'typed here' })
      v1.meta.change((doc: any) => { doc.groups[g].color = '#112233' })
      releaseOlder(empty)
      await older
      expect(reads.fetchDiagramRender, 'void-run guard: the d1 projection ran').toHaveBeenCalledWith('d1')
      if (guard === 'out-of-order') expect(reads.fetchDiagramRender).toHaveBeenCalledTimes(2)
      expect(groupOf(g)?.color, 'the store never got the colour').toBe('#336699')
      await vi.waitFor(() => expect(read(v1.meta).groups[g].name).toBe('typed here'), { timeout: 5_000 })
      await settleWrites()
      expect(hold.held.length, 'void-run guard: the listener was held').toBeGreaterThan(0)
      expect(read(v1.meta).groups[g].color, 'the colleague colour survives this tab\'s write').toBe('#112233')
      hold.gate = false
      for (const run of hold.held.splice(0)) run()
    })
  }

  it('after this tab wrote a group, a colleague rename the store never received survives the next full-set write', async () => {
    const v1 = versionGraph()
    const hold = holdMeta(v1)
    await boot(v1, 'V1')
    const g = useModelStore.getState().addGroup({ name: 'Zone', color: '#336699', objectIds: [] } as any)
    const h = useModelStore.getState().addGroup({ name: 'Other', color: '#336699', objectIds: [] } as any)
    await vi.waitFor(() => expect(read(v1.meta).groups?.[h]?.name).toBe('Other'), { timeout: 5_000 })
    await settleWrites()
    hold.gate = true
    useModelStore.getState().updateGroup(g, { name: 'typed here' })
    await vi.waitFor(() => expect(read(v1.meta).groups[g].name).toBe('typed here'), { timeout: 5_000 })
    await settleWrites()
    v1.meta.change((doc: any) => { doc.groups[g].name = 'Theirs' })
    useModelStore.getState().updateGroup(h, { color: '#222222' })
    await vi.waitFor(() => expect(read(v1.meta).groups[h].color).toBe('#222222'), { timeout: 5_000 })
    await settleWrites()
    expect(hold.held.length, 'void-run guard: the listener was held').toBeGreaterThan(0)
    expect(groupOf(g)?.name, 'the store never got the rename').toBe('typed here')
    expect(read(v1.meta).groups[g].name, 'the colleague rename survives the next write').toBe('Theirs')
    hold.gate = false
    for (const run of hold.held.splice(0)) run()
  })

  it('a write that MERGED a colleague colour still retires the staged name; a later colleague rename is not undone', async () => {
    const v1 = versionGraph()
    const hold = holdMeta(v1)
    await boot(v1, 'V1')
    const g = useModelStore.getState().addGroup({ name: 'Zone', color: '#336699', objectIds: [] } as any)
    const h = useModelStore.getState().addGroup({ name: 'Other', color: '#336699', objectIds: [] } as any)
    await vi.waitFor(() => expect(read(v1.meta).groups?.[h]?.name).toBe('Other'), { timeout: 5_000 })
    useModelStore.setState({ currentDiagramId: 'd1' } as any)
    await settleWrites()
    hold.gate = true // only the explicit projections below reach the store
    const render = () => ({ projectionGeneration: 1, objects: [], connections: [], groups: Object.values(JSON.parse(JSON.stringify(read(v1.meta).groups))) })
    reads.fetchDiagramRender.mockReset()
    reads.fetchDiagramRender.mockImplementation(async () => render())
    await (window as any).__projectActive('d1')
    await settleWrites()
    // The case itself: typed name, colleague colour before the write.
    useModelStore.getState().updateGroup(g, { name: 'typed here' })
    v1.meta.change((doc: any) => { doc.groups[g].color = '#112233' })
    await vi.waitFor(() => expect(read(v1.meta).groups[g].name).toBe('typed here'), { timeout: 5_000 })
    await settleWrites()
    expect(read(v1.meta).groups[g].color).toBe('#112233')
    // Afterwards a colleague renames the group; a projection shows it.
    v1.meta.change((doc: any) => { doc.groups[g].name = 'Theirs' })
    reads.fetchDiagramRender.mockClear()
    await (window as any).__projectActive('d1')
    expect(reads.fetchDiagramRender, 'void-run guard').toHaveBeenCalledWith('d1')
    expect(groupOf(g)?.name, 'the screen shows the colleague rename').toBe('Theirs')
    // This tab edits ANOTHER group: the full-set write must not undo the rename.
    useModelStore.getState().updateGroup(h, { color: '#222222' })
    await vi.waitFor(() => expect(read(v1.meta).groups[h].color).toBe('#222222'), { timeout: 5_000 })
    await settleWrites()
    expect(read(v1.meta).groups[g].name, 'the colleague rename survives').toBe('Theirs')
  })

  // ---- Groups deleted while an edit of theirs was still waiting for its write ----
  // Measured in the browser: create 3 groups, Ctrl+Z x3, redo x3,
  // Ctrl+Z x3 at 35, 100 or 160 ms: lost 18 times of 18, badge « ready ».
  const addThreeGroups = () => ['One', 'Two', 'Three'].map((name) =>
    useModelStore.getState().addGroup({ name, color: '#336699', objectIds: [] } as any))
  const DELETE_GESTURES: Record<string, (ids: string[]) => Promise<void>> = {
    'three deletes in one task': async (ids) => {
      for (const id of ids) useModelStore.getState().deleteGroup(id)
    },
    'three deletes 60 ms apart': async (ids) => {
      for (const id of ids) {
        useModelStore.getState().deleteGroup(id)
        await new Promise((resolve) => setTimeout(resolve, 60))
      }
    },
    'a rename, then the delete before it is written': async (ids) => {
      for (const id of ids) {
        useModelStore.getState().updateGroup(id, { name: 'typed' })
        useModelStore.getState().deleteGroup(id)
      }
    },
    'a rename of all, then the multi-selection delete before it is written': async (ids) => {
      for (const id of ids) useModelStore.getState().updateGroup(id, { name: 'typed' })
      useModelStore.setState({ selectedItems: ids.map((id) => ({ id, type: 'group' })) } as any)
      useModelStore.getState().deleteSelectedItems()
    },
    'undo x3, redo x3, undo x3 of the creations': async (ids) => {
      const steps = [...ids.map(() => 'undo'), ...ids.map(() => 'redo'), ...ids.map(() => 'undo')] as Array<'undo' | 'redo'>
      for (const step of steps) expect(undoHistory[step](), 'void-run guard: the step applied').toBe(true)
    },
  }
  for (const [gesture, run] of Object.entries(DELETE_GESTURES)) {
    it(`deleted groups stay deleted: ${gesture}`, async () => {
      const v1 = versionGraph()
      const hold = holdMeta(v1)
      await boot(v1, 'V1')
      useUIStore.setState({ currentView: 'diagram' } as any)
      useModelStore.setState({ currentDiagramId: 'd1' } as any)
      await settleWrites()
      undoHistory.clear()
      // No refresh reaches a tab whose user keeps working (`scheduleLiveSyncRefresh`
      // waits for a pause): it lands after the gesture, below.
      hold.gate = true
      const ids: string[] = []
      for (const name of ['One', 'Two', 'Three']) {
        ids.push(useModelStore.getState().addGroup({ name, color: '#336699', objectIds: [] } as any))
        undoHistory.seal()
        undoHistory.endTask()
      }
      await vi.waitFor(() => expect(Object.keys(read(v1.meta).groups)).toEqual(expect.arrayContaining(ids)), { timeout: 5_000 })
      await run(ids)
      expect(ids.filter((id) => groupOf(id)), 'void-run guard: the gesture emptied the store').toEqual([])
      // Watched at every store change, not only at the end: once a deleted
      // group is back on screen, the journaled delete sometimes takes it out
      // again and sometimes the next write puts it back into ModelMeta.
      const cameBack = new Set<string>()
      const unwatch = useModelStore.subscribe((s) => {
        for (const g of s.groups) if (ids.includes(g.id)) cameBack.add(g.name)
      })
      await settleWrites()
      expect(hold.held.length, 'void-run guard: the refresh was held').toBeGreaterThan(0)
      hold.gate = false
      for (const release of hold.held.splice(0)) release()
      await settleWrites()
      // The store's full set is written again by any later edit: a group that
      // came back on screen would go back into ModelMeta here.
      const later = useModelStore.getState().addGroup({ name: 'Later', color: '#336699', objectIds: [] } as any)
      await vi.waitFor(() => expect(read(v1.meta).groups[later]?.name).toBe('Later'), { timeout: 5_000 })
      await settleWrites()
      unwatch()
      expect([...cameBack], 'back on screen, even for a moment').toEqual([])
      expect(ids.filter((id) => groupOf(id)), 'back on screen').toEqual([])
      expect(ids.filter((id) => read(v1.meta).groups[id]), 'back in ModelMeta').toEqual([])
    })
  }

  // Measured in the browser with the staged edit already dropped: a projection
  // 25 ms after an undo listed the removed group on the diagram again. The
  // redo then recorded no membership, and the next undo was refused and
  // dropped: the group stayed.
  const box = { position: { x: 0, y: 0 }, size: { width: 100, height: 80 } }
  const shape = (name: string) => useModelStore.getState().addObject({ name, type: 'system', ...box } as any)
  const NEW_MEMBER = {
    group: { list: 'groupIds', add: () => {
      const id = useModelStore.getState().addGroup({ name: 'New', color: '#336699', objectIds: [], ...box } as any)
      useModelStore.getState().addGroupToDiagram(id)
      return id
    } },
    object: { list: 'objectIds', add: () => shape('New') },
    connection: { list: 'connectionIds', add: ([fromId, toId]: string[]) =>
      useModelStore.getState().addConnection({ fromId, toId, label: 'New' } as any) },
  } as const
  for (const [kind, { list, add }] of Object.entries(NEW_MEMBER)) {
    it(`undo, redo, undo of a new ${kind}, a projection after each: off the diagram, and no step is lost`, async () => {
      const v1 = versionGraph()
      await boot(v1, 'V1')
      reads.fetchDiagramRender.mockReset()
      reads.fetchDiagramRender.mockResolvedValue({ projectionGeneration: 1, objects: [], connections: [], groups: [] })
      useUIStore.setState({ currentView: 'diagram' } as any)
      const d = addDiagram('D')
      useModelStore.getState().setCurrentDiagram(d)
      await settleWrites()
      const ends = [shape('A'), shape('B')]
      await settleWrites()
      undoHistory.clear()
      undoHistory.endTask()
      const id = add(ends)
      const listed = () => useModelStore.getState().diagrams.find((x) => x.id === d)![list].includes(id)
      const inDoc = () => read(v1.shard).diagrams[d]?.[list]?.includes(id)
      await vi.waitFor(() => expect(inDoc(), 'void-run guard: the creation is written').toBe(true), { timeout: 5_000 })
      await settleWrites()
      const seen: Record<string, boolean> = {}
      for (const step of ['undo', 'redo', 'undo'] as const) {
        const done = undoHistory[step]()
        await (window as any).__projectActive(d)
        seen[`${Object.keys(seen).length + 1} ${step}`] = done && listed() === (step === 'redo')
      }
      expect(seen).toEqual({ '1 undo': true, '2 redo': true, '3 undo': true })
      await settleWrites()
      expect([listed(), inDoc()], 'still off the diagram once written').toEqual([false, false])
    })
  }

  // Measured in the browser: while a colleague kept editing another group, the
  // three groups this user removed stayed on the server and in her tab, 1 round
  // of 9 — her tab, not refreshed yet, wrote its whole set of groups back.
  it('a tab not refreshed yet does not write back a group a colleague deleted, nor drop one he created', async () => {
    const v1 = versionGraph()
    const hold = holdMeta(v1)
    await boot(v1, 'V1')
    const [mine, his] = addThreeGroups()
    await vi.waitFor(() => expect(read(v1.meta).groups[his]?.name).toBe('Two'), { timeout: 5_000 })
    await settleWrites()
    hold.gate = true
    v1.meta.change((m: any) => {
      delete m.groups[his]
      m.groups.theirs = { id: 'theirs', name: 'Theirs', color: '#336699', objectIds: [], tagAssignments: {}, tagOrder: [] }
    })
    expect([!!groupOf(his), !!groupOf('theirs')], 'void-run guard: this tab has not heard').toEqual([true, false])
    useModelStore.getState().updateGroup(mine, { name: 'Renamed here' })
    await vi.waitFor(() => expect(read(v1.meta).groups[mine]?.name).toBe('Renamed here'), { timeout: 5_000 })
    await settleWrites()
    expect([!!read(v1.meta).groups[his], !!read(v1.meta).groups.theirs]).toEqual([false, true])
  })

  describe('deleted groups, further cases', () => {
    beforeEach(() => { pendingEntityIntents.__forgetInMemoryForTest(KEY) })
    const S = () => useModelStore.getState()
    const mk = (name: string) => S().addGroup({ name, color: '#336699', objectIds: [] } as any)
    const G = (id: string, name = id) => ({ id, name, color: '#336699', objectIds: [], tagAssignments: {}, tagOrder: [] })
    const project = (d = 'd1') => (window as any).__projectActive(d)
    const names = (v: any) => Object.values(read(v.meta).groups).map((g: any) => g.name).sort()
    const shown = () => S().groups.map((g) => g.name).sort()
    const summarize = (v: any) => {
      const head = repo.create<RegistryShard>({ diagrams: {} } as RegistryShard)
      v.root.change((d: any) => { d.registryWriteUrl = head.url; d.registrySummaryOnly = true })
    }

    for (const mode of ['ordinary', 'summary'] as const) {
      const start = async (seed: (m: any) => void = () => undefined, hold = false) => {
        const v1 = versionGraph()
        if (mode === 'summary') summarize(v1)
        v1.meta.change(seed)
        const h = holdMeta(v1)
        await boot(v1, 'V1')
        if (mode === 'summary') expect((await import('./bridge')).isRegistrySummaryOnlyActive(), 'void-run guard: summary').toBe(true)
        useModelStore.setState({ currentDiagramId: 'd1' } as any)
        await project()
        await settleWrites()
        h.gate = hold
        return { v1, h }
      }

      it(`S1 [${mode}] create then delete before the first write, a projection between and after`, async () => {
        const { v1 } = await start()
        const a = mk('A'); await project()
        expect(read(v1.meta).groups[a], 'void-run guard: unwritten').toBeUndefined()
        S().deleteGroup(a); await project()
        expect(groupOf(a), 'back on screen').toBeUndefined()
        mk('B'); await settleWrites(); await project(); await settleWrites()
        expect([names(v1), shown()]).toEqual([['B'], ['B']])
      })

      it(`S2b [${mode}] delete, the write at the stop never lands, restart`, async () => {
        const { v1 } = await start((m) => { m.groups.x = G('x'); m.groups.y = G('y'); m.domains.dx = { id: 'dx', name: 'dx' } })
        const spy = vi.spyOn(v1.meta, 'change').mockImplementation(() => { throw new Error('killed') })
        S().deleteGroup('x'); S().deleteDomain('dx')
        try { await stop() } catch { /* the kill */ }
        spy.mockRestore()
        expect(read(v1.meta).groups.x, 'void-run guard: not written').toBeTruthy()
        resetStores()
        await boot(v1, 'V1'); useModelStore.setState({ currentDiagramId: 'd1' } as any)
        await project(); await settleWrites()
        S().updateGroup('y', { name: 'y2' }); await settleWrites(); await settleWrites()
        expect([names(v1), shown(), Object.keys(read(v1.meta).domains)]).toEqual([['y2'], ['y2'], []])
      })

      it(`S6 [${mode}] a stale tab: colleague delete and creation of groups survive an edit and a delete here`, async () => {
        const { v1 } = await start((m) => { for (const id of ['mine', 'his', 'gone']) m.groups[id] = G(id) }, true)
        v1.meta.change((m: any) => { delete m.groups.his; m.groups.theirs = G('theirs') })
        S().updateGroup('mine', { name: 'mine2' }); S().deleteGroup('gone')
        await settleWrites()
        expect(names(v1)).toEqual(['mine2', 'theirs'])
      })
    }

    it('K3 the projected group itself put back after the written delete, no projection between', async () => {
      const v1 = versionGraph()
      v1.meta.change((m: any) => { m.groups.x = G('x') })
      const h = holdMeta(v1)
      await boot(v1, 'V1'); useModelStore.setState({ currentDiagramId: 'd1' } as any)
      await project(); await settleWrites()
      const projected = groupOf('x')!
      h.gate = true
      S().deleteGroup('x')
      await vi.waitFor(() => expect(read(v1.meta).groups.x).toBeUndefined(), { timeout: 5_000 })
      useModelStore.setState((s) => ({ groups: [...s.groups, projected] }))
      await settleWrites()
      expect(read(v1.meta).groups.x?.name).toBe('x')
    })

    it('KN1 a group delete is written, and hidden until then, even if the journal has lost it', async () => {
      const v1 = versionGraph()
      v1.meta.change((m: any) => { m.groups.x = G('x') })
      await boot(v1, 'V1'); useModelStore.setState({ currentDiagramId: 'd1' } as any)
      await project(); await settleWrites()
      expect(groupOf('x'), 'void-run guard: in the store').toBeTruthy()
      S().deleteGroup('x')
      pendingEntityIntents.__forgetInMemoryForTest(KEY)
      await project()
      expect(read(v1.meta).groups.x, 'void-run guard: not written yet').toBeTruthy()
      expect(groupOf('x'), 'hidden').toBeUndefined()
      await settleWrites()
      expect([groupOf('x'), read(v1.meta).groups.x]).toEqual([undefined, undefined])
    })

    it('K6groups known only from the render, map absent: an edit here does not leave them out of the new map', async () => {
      const v1 = versionGraph()
      v1.meta.change((m: any) => { delete m.groups })
      reads.fetchDiagramRender.mockReset()
      reads.fetchDiagramRender.mockResolvedValue({ projectionGeneration: 1, objects: [], connections: [], groups: [G('r')] })
      await boot(v1, 'V1'); useModelStore.setState({ currentDiagramId: 'd1' } as any)
      await project(); await settleWrites()
      expect(shown(), 'void-run guard').toEqual(['r'])
      mk('A'); await settleWrites()
      expect(names(v1)).toEqual(['A', 'r'])
    })

    it('K12 a journaled domain delete is written although this tab never saw the domain', async () => {
      const v1 = versionGraph()
      const h = holdMeta(v1)
      await boot(v1, 'V1'); useModelStore.setState({ currentDiagramId: 'd1' } as any)
      await project(); await settleWrites()
      h.gate = true
      pendingEntityIntents.recordDelete(KEY, 'domain', 'late')
      v1.meta.change((m: any) => { m.domains.late = { id: 'late', name: 'late' } })
      S().addDomain({ name: 'mine' } as any)
      await settleWrites(); await settleWrites()
      expect(Object.values(read(v1.meta).domains).map((d: any) => d.name)).toEqual(['mine'])
    })

    it('K18 a colleague field landing between a replayed domain and the next write survives', async () => {
      const v1 = versionGraph()
      v1.meta.change((m: any) => { m.domains.b = { id: 'b', name: 'b' } })
      let landed = false
      v1.meta.on('change', () => {
        if (landed || read(v1.meta).domains.b.name !== 'b2') return
        landed = true
        queueMicrotask(() => v1.meta.change((m: any) => { m.domains.b.description = 'theirs' }))
      })
      const h = holdMeta(v1)
      await boot(v1, 'V1'); useModelStore.setState({ currentDiagramId: 'd1' } as any)
      await project(); await settleWrites()
      S().updateDomain('b', { name: 'b2' })
      await project()
      expect(S().domains[0].name, 'void-run guard: the projection took the edit back').toBe('b')
      h.gate = true
      S().addDomain({ name: 'other' } as any)
      for (let i = 0; i < 4; i += 1) await settleWrites()
      expect(landed, 'void-run guard: replayed').toBe(true)
      expect(read(v1.meta).domains.b).toMatchObject({ name: 'b2', description: 'theirs' })
    })
  })

  // The same write, for the domains and the tags.
  const SMALL = {
    domains: { slice: 'domains', make: (id: string, name = id) => ({ id, name }) },
    tagSnapshots: { slice: 'tags', make: (id: string, name = id) => ({ tagId: id, value: name, groupId: 'x', color: '#336699' }) },
  } as const
  for (const [field, { slice, make }] of Object.entries(SMALL)) {
    const nameOf = (x: any) => x?.name ?? x?.value
    const inStore = (id: string) => (useModelStore.getState()[slice] as any[]).find((x) => (x.id ?? x.tagId) === id)
    const set = (next: (list: any[]) => any[]) =>
      useModelStore.setState((s: any) => ({ [slice]: next(s[slice]) }) as any)
    /** ModelMeta holds `his` and `mine`; this tab has them, then hears nothing more. */
    const staleTab = async () => {
      const v1 = versionGraph()
      v1.meta.change((m: any) => { for (const id of ['his', 'mine']) m[field][id] = make(id) })
      const hold = holdMeta(v1)
      await boot(v1, 'V1')
      useModelStore.setState({ currentDiagramId: 'd1' } as any)
      await (window as any).__projectActive('d1')
      await settleWrites()
      expect([!!inStore('his'), !!inStore('mine')], 'void-run guard: in the store').toEqual([true, true])
      hold.gate = true
      return { v1, hold, held: () => read(v1.meta)[field] as Record<string, any> }
    }

    it(`${field}: a tab not refreshed yet keeps a colleague's delete, creation and rename, and writes its own`, async () => {
      const { v1, held } = await staleTab()
      v1.meta.change((m: any) => { delete m[field].his; m[field].theirs = make('theirs') })
      set((list) => [...list, make('new')])
      await vi.waitFor(() => expect(held().new).toBeTruthy(), { timeout: 5_000 })
      await settleWrites()
      expect(Object.keys(held()).sort()).toEqual(['mine', 'new', 'theirs'])
      v1.meta.change((m: any) => { m[field].mine = make('mine', 'Theirs') })
      set((list) => list.filter((x) => (x.id ?? x.tagId) !== 'new'))
      await vi.waitFor(() => expect(held().new).toBeUndefined(), { timeout: 5_000 })
      await settleWrites()
      expect([Object.keys(held()).sort(), nameOf(held().mine)]).toEqual([['mine', 'theirs'], 'Theirs'])
    })

    it(`${field}: one taken out here goes, and comes back when put back at once or later`, async () => {
      const { held } = await staleTab()
      for (const wait of [0, 400]) {
        const value = inStore('mine')
        set((list) => list.filter((x) => (x.id ?? x.tagId) !== 'mine'))
        await new Promise((resolve) => setTimeout(resolve, wait))
        if (wait) expect(held().mine, 'void-run guard: the delete was written').toBeUndefined()
        set((list) => [...list, value])
        await settleWrites()
        expect(held().mine, `put back after ${wait} ms`).toBeTruthy()
      }
    })

    it(`${field}: a creation, an edit and a delete are written even if the journal has lost them`, async () => {
      const { held } = await staleTab()
      set((list) => [...list.filter((x) => (x.id ?? x.tagId) !== 'his').map((x) => (
        (x.id ?? x.tagId) === 'mine' ? make('mine', 'Edited') : x)), make('new')])
      const kind = field === 'domains' ? 'domain' : 'tagSnapshot'
      expect(pendingEntityIntents.has(KEY, kind, 'new'), 'void-run guard: it had them').toBe(true)
      pendingEntityIntents.__forgetInMemoryForTest(KEY)
      expect(pendingEntityIntents.has(KEY, kind, 'new')).toBe(false)
      await settleWrites()
      expect([Object.keys(held()).sort(), nameOf(held().mine)]).toEqual([['mine', 'new'], 'Edited'])
    })
  }

  const SMALL_DOORS: Record<string, { field: 'domains' | 'tagSnapshots'; put: () => string }> = {
    addDomain: { field: 'domains', put: () => useModelStore.getState().addDomain({ name: 'New' }) },
    'applyJsonImport, a domain': { field: 'domains', put: () => {
      useModelStore.getState().applyJsonImport({ domains: [SMALL.domains.make('in')], tags: [], objects: [], connections: [], groups: [], diagrams: [], flows: [] } as any)
      return 'in'
    } },
    'applyJsonImport, a tag': { field: 'tagSnapshots', put: () => {
      useModelStore.getState().applyJsonImport({ domains: [], tags: [SMALL.tagSnapshots.make('in')], objects: [], connections: [], groups: [], diagrams: [], flows: [] } as any)
      return 'in'
    } },
    'importModel, a tag': { field: 'tagSnapshots', put: () => {
      useModelStore.getState().importModel({ objects: [], connections: [], groups: [], diagrams: [], tags: [SMALL.tagSnapshots.make('in')] } as any)
      return 'in'
    } },
    'addTagToGroup (a tag chosen in the catalog)': { field: 'tagSnapshots', put: () => {
      const g = useModelStore.getState().addGroup({ name: 'G', color: '#336699', objectIds: [] } as any)
      useModelStore.getState().addTagToGroup(g, 'in', SMALL.tagSnapshots.make('in') as any)
      return 'in'
    } },
  }
  for (const [door, { field, put }] of Object.entries(SMALL_DOORS)) {
    it(`written by ${door}`, async () => {
      const v1 = versionGraph()
      await boot(v1, 'V1')
      await settleWrites()
      expect(read(v1.meta)[field], 'void-run guard: the map is there, empty').toEqual({})
      const id = put()
      await vi.waitFor(() => expect(read(v1.meta)[field][id]).toBeTruthy(), { timeout: 5_000 })
    })
  }

  it('an object of a domain a colleague deleted does not bring the domain back when it is edited', async () => {
    const v1 = versionGraph()
    v1.meta.change((m: any) => { m.domains.his = { id: 'his', name: 'His' } })
    const hold = holdMeta(v1)
    await boot(v1, 'V1')
    useModelStore.setState({ currentDiagramId: 'd1' } as any)
    await (window as any).__projectActive('d1')
    const g = useModelStore.getState().addGroup({ name: 'Zone', color: '#336699', objectIds: [], domainId: 'his' } as any)
    await vi.waitFor(() => expect(read(v1.meta).groups[g]?.domainId).toBe('his'), { timeout: 5_000 })
    await settleWrites()
    hold.gate = true
    v1.meta.change((m: any) => { delete m.domains.his })
    useModelStore.getState().updateGroup(g, { name: 'Zone 2' })
    await vi.waitFor(() => expect(read(v1.meta).groups[g]?.name).toBe('Zone 2'), { timeout: 5_000 })
    await settleWrites()
    expect(read(v1.meta).domains).toEqual({})
    hold.gate = false
    for (const release of hold.held.splice(0)) release()
    await (window as any).__projectActive('d1')
    expect([groupOf(g)?.name, useModelStore.getState().domains]).toEqual(['Zone 2', []])
  })

  // A group ModelMeta lacks is written only if it was edited here: every store
  // action that puts one in must count as such, in a workspace whose map
  // exists already and is empty.
  const groupValue = (id: string) => ({
    id, name: id, color: '#336699', objectIds: [], tagAssignments: {}, tagOrder: [],
  })
  const DOORS: Record<string, (group: any) => string> = {
    addGroup: (group) => useModelStore.getState().addGroup(group),
    'importModel (DSL, file)': (group) => {
      useModelStore.getState().importModel({ objects: [], connections: [], groups: [group], diagrams: [] } as any)
      return group.id
    },
    'applyJsonImport': (group) => {
      useModelStore.getState().applyJsonImport({
        domains: [], tags: [], objects: [], connections: [], groups: [group], diagrams: [], flows: [],
      } as any)
      return group.id
    },
    'pasteEntities (paste, duplicate)': (group) => {
      useModelStore.getState().pasteEntities({
        mode: 'copy', newObjects: [], newGroups: [group], newConnections: [],
        addObjectIds: [], addGroupIds: [], addConnectionIds: [], placements: {}, routes: {}, selection: [],
      } as any)
      return group.id
    },
    restoreDeletedEntities: (group) => {
      useModelStore.getState().restoreDeletedEntities({ groups: [group] })
      return group.id
    },
  }
  for (const [door, put] of Object.entries(DOORS)) {
    it(`a group put in by ${door} is written`, async () => {
      const v1 = versionGraph()
      await boot(v1, 'V1')
      const d = addDiagram('D')
      useModelStore.getState().setCurrentDiagram(d)
      await settleWrites()
      expect(read(v1.meta).groups, 'void-run guard: the map is there, empty').toEqual({})
      const id = put(groupValue('g-door'))
      expect(groupOf(id), 'void-run guard: in the store').toBeTruthy()
      await vi.waitFor(() => expect(read(v1.meta).groups[id]).toBeTruthy(), { timeout: 5_000 })
    })
  }

  it('undo of a delete already written puts the group back, in ModelMeta too', async () => {
    const v1 = versionGraph()
    await boot(v1, 'V1')
    useUIStore.setState({ currentView: 'diagram' } as any)
    const d = addDiagram('D')
    useModelStore.getState().setCurrentDiagram(d)
    await settleWrites()
    const [g] = addThreeGroups()
    await vi.waitFor(() => expect(read(v1.meta).groups[g]).toBeTruthy(), { timeout: 5_000 })
    await settleWrites()
    undoHistory.clear()
    undoHistory.endTask()
    useModelStore.getState().deleteGroup(g)
    await vi.waitFor(() => expect(read(v1.meta).groups[g]).toBeUndefined(), { timeout: 5_000 })
    await settleWrites()
    expect(undoHistory.undo()).toBe(true)
    await vi.waitFor(() => expect(read(v1.meta).groups[g]?.name).toBe('One'), { timeout: 5_000 })
    await settleWrites()
    expect(groupOf(g)?.name).toBe('One')
  })

  it('a group a colleague deletes, then restores, survives this tab\'s writes', async () => {
    const v1 = versionGraph()
    await boot(v1, 'V1')
    const [mine, his] = addThreeGroups()
    await vi.waitFor(() => expect(read(v1.meta).groups[his]).toBeTruthy(), { timeout: 5_000 })
    await settleWrites()
    const value = JSON.parse(JSON.stringify(read(v1.meta).groups[his]))
    for (const [step, present] of [['delete', false], ['restore', true]] as const) {
      v1.meta.change((m: any) => { if (present) m.groups[his] = value; else delete m.groups[his] })
      useModelStore.getState().updateGroup(mine, { name: `mine after ${step}` })
      await vi.waitFor(() => expect(read(v1.meta).groups[mine].name).toBe(`mine after ${step}`), { timeout: 5_000 })
      await settleWrites()
      expect(!!read(v1.meta).groups[his], step).toBe(present)
    }
  })

  it('a group deleted here, then restored by a colleague, is shown again and survives this tab\'s writes', async () => {
    const v1 = versionGraph()
    await boot(v1, 'V1')
    useModelStore.setState({ currentDiagramId: 'd1' } as any)
    const [mine, gone] = addThreeGroups()
    await vi.waitFor(() => expect(read(v1.meta).groups[gone]).toBeTruthy(), { timeout: 5_000 })
    await settleWrites()
    const value = JSON.parse(JSON.stringify(read(v1.meta).groups[gone]))
    useModelStore.getState().deleteGroup(gone)
    await vi.waitFor(() => expect(read(v1.meta).groups[gone]).toBeUndefined(), { timeout: 5_000 })
    await settleWrites()
    v1.meta.change((m: any) => { m.groups[gone] = value })
    await (window as any).__projectActive('d1')
    expect(groupOf(gone)?.name, 'shown again').toBe('Two')
    useModelStore.getState().updateGroup(mine, { name: 'after' })
    await vi.waitFor(() => expect(read(v1.meta).groups[mine].name).toBe('after'), { timeout: 5_000 })
    await settleWrites()
    expect(read(v1.meta).groups[gone]?.name).toBe('Two')
  })

  it('offline: a delete here and a colleague\'s edit of the same group merge into a delete, and it stays', async () => {
    const v1 = versionGraph()
    await boot(v1, 'V1')
    const [mine, both] = addThreeGroups()
    await vi.waitFor(() => expect(read(v1.meta).groups[both]).toBeTruthy(), { timeout: 5_000 })
    await settleWrites()
    const theirs = automergeChange(automergeClone(v1.meta.doc() as any), (m: any) => { m.groups[both].name = 'Theirs' })
    useModelStore.getState().updateGroup(both, { name: 'typed' })
    useModelStore.getState().deleteGroup(both)
    await vi.waitFor(() => expect(read(v1.meta).groups[both]).toBeUndefined(), { timeout: 5_000 })
    v1.meta.update((doc: any) => automergeMerge(doc, theirs as any) as any)
    useModelStore.getState().updateGroup(mine, { name: 'after the reconnection' })
    await vi.waitFor(() => expect(read(v1.meta).groups[mine].name).toBe('after the reconnection'), { timeout: 5_000 })
    await settleWrites()
    expect([!!groupOf(both), !!read(v1.meta).groups[both]]).toEqual([false, false])
  })

  it('a member is hidden only while its delete is owed: settled without one, the diagram lists it again', async () => {
    const v1 = versionGraph()
    await boot(v1, 'V1')
    reads.fetchDiagramRender.mockReset()
    reads.fetchDiagramRender.mockResolvedValue({ projectionGeneration: 1, objects: [], connections: [], groups: [] })
    const d = addDiagram('D')
    useModelStore.getState().setCurrentDiagram(d)
    await settleWrites()
    const id = shape('Kept')
    await vi.waitFor(() => expect(read(v1.shard).diagrams[d].objectIds).toContain(id), { timeout: 5_000 })
    await settleWrites()
    const listed = async () => {
      await (window as any).__projectActive(d)
      return useModelStore.getState().diagrams.find((x) => x.id === d)!.objectIds.includes(id)
    }
    expect(await listed()).toBe(true)
    pendingEntityIntents.recordDelete(KEY, 'object', id)
    expect(await listed(), 'owed').toBe(false)
    pendingEntityIntents.acknowledge(KEY, 'object', [id], pendingEntityIntents.revisionNow)
    expect(await listed(), 'settled, the document still lists it').toBe(true)
  })

  for (const pause of [0, 400]) {
    it(`a deleted group brought back by undo ${pause} ms later is written again, untouched as it was`, async () => {
      const v1 = versionGraph()
      await boot(v1, 'V1')
      const [g] = addThreeGroups()
      await vi.waitFor(() => expect(read(v1.meta).groups[g]?.name).toBe('One'), { timeout: 5_000 })
      await settleWrites()
      // The projected group itself, no edit of it pending.
      useModelStore.setState({ currentDiagramId: 'd1' } as any)
      await (window as any).__projectActive('d1')
      const projected = groupOf(g)!
      useModelStore.getState().deleteGroup(g)
      await new Promise((resolve) => setTimeout(resolve, pause))
      if (pause) expect(read(v1.meta).groups[g], 'void-run guard: the delete was written').toBeUndefined()
      useModelStore.setState((s) => ({ groups: [...s.groups, projected] }))
      await settleWrites()
      expect([groupOf(g)?.name, read(v1.meta).groups[g]?.name]).toEqual(['One', 'One'])
    })
  }

  it('a deleted group the user restores at once comes back with the name typed just before', async () => {
    const v1 = versionGraph()
    await boot(v1, 'V1')
    const [g] = addThreeGroups()
    await vi.waitFor(() => expect(read(v1.meta).groups[g]?.name).toBe('One'), { timeout: 5_000 })
    await settleWrites()
    useModelStore.getState().updateGroup(g, { name: 'typed' })
    const typed = groupOf(g)!
    useModelStore.getState().deleteGroup(g)
    useModelStore.setState((s) => ({ groups: [...s.groups, { ...typed }] }))
    await vi.waitFor(() => expect(read(v1.meta).groups[g]?.name).toBe('typed'), { timeout: 5_000 })
    await settleWrites()
    expect(groupOf(g)?.name).toBe('typed')
  })

  it('an UNTAGGED or null-tagged ledger entry is this session\'s own: activated, pinned, answered', async () => {
    // Persisted before the tag existed, or by a session that could not name
    // its workspace: neither says "elsewhere".
    const v1 = versionGraph()
    const legacy = repo.create<{ value: string }>({ value: 'persisted before the tag' })
    const unnamed = repo.create<{ value: string }>({ value: 'marked by an unnamed session' })
    await workspaceKvStore().set(LEDGER_KEY, [
      { documentId: legacy.documentId, heads: [...getHeads(legacy.doc() as never)] },
      { documentId: unnamed.documentId, heads: [...getHeads(unnamed.doc() as never)], workspace: null },
    ])
    const find = vi.spyOn(repo, 'find')
    await boot(v1, 'V1')
    const { __bridgeDurableHeadDocumentIdsForTest } = await import('./bridge')
    expect(__bridgeDurableHeadDocumentIdsForTest()).toEqual(expect.arrayContaining([legacy.documentId, unnamed.documentId]))
    await expect(repoModule.activeDocumentShare.shareConfig.access(peer, legacy.documentId as DocumentId)).resolves.toBe(true)
    await expect(repoModule.activeDocumentShare.shareConfig.access(peer, unnamed.documentId as DocumentId)).resolves.toBe(true)
    expect(repoModule.activeDocumentShare.isPinned(legacy.documentId)).toBe(true)
    // Re-presented: the Repo is asked for it (after a reload nothing else loads it).
    expect(find).toHaveBeenCalledWith(legacy.url as AutomergeUrl)
  })

  // Every kind the journal knows is flagged written by its own write path
  // (architect, v24: a future path that forgets noteWritten would make
  // noteDetached force a field that may have synced). Comments and flows need
  // an active diagram this harness has not: bridgeAbsentContainer.test.ts
  // covers them through their replay. A kind added to the registry fails the first test until it
  // is covered somewhere.
  const writtenByKind: Record<string, { create: () => string; edit: (id: string) => void; field: string }> = {
    group: {
      create: () => useModelStore.getState().addGroup({ name: 'Created', objectIds: [] } as any),
      edit: (id) => useModelStore.getState().updateGroup(id, { name: 'Renamed' }), field: 'name',
    },
    domain: {
      create: () => useModelStore.getState().addDomain({ name: 'Created' } as any),
      edit: (id) => useModelStore.getState().updateDomain(id, { name: 'Renamed' }), field: 'name',
    },
    tagSnapshot: {
      create: () => { useModelStore.setState((st) => ({ tags: [...st.tags, { tagId: 'qa-tag', label: 'Created' } as any] })); return 'qa-tag' },
      edit: (id) => useModelStore.setState((st) => ({ tags: st.tags.map((tag: any) => tag.tagId === id ? { ...tag, label: 'Renamed' } : tag) })),
      field: 'label',
    },
    decisionRecord: {
      create: () => useModelStore.getState().addDecisionRecord({ title: 'Created', summary: 's', status: 'proposed', author: 'You', content: '' } as any),
      edit: (id) => useModelStore.getState().updateDecisionRecord(id, { title: 'Renamed' }), field: 'title',
    },
    diagram: {
      create: () => addDiagram('Created'),
      edit: (id) => useModelStore.getState().updateDiagram(id, { name: 'Renamed' }), field: 'name',
    },
  }
  // Objects and connections are flagged by markWritten in their overlay write:
  // the « typed connected just before the frame » cases above and
  // entityIntents.test.ts cover them.
  const coveredElsewhere = ['object', 'connection', 'comment', 'flow']

  it('every intent kind has a written-flag test', () => {
    const all = ['object', 'connection', ...SMALL_COLLECTION_INTENT_KINDS, ...DIAGRAM_COLLECTION_INTENT_KINDS, 'diagram']
    expect([...Object.keys(writtenByKind), ...coveredElsewhere].sort()).toEqual([...all].sort())
  })

  it.each(Object.keys(writtenByKind).map((kind) => [kind]))('a %s field typed online is flagged written in the task that wrote it (correctness review of v22)', async (kind) => {
    const v1 = versionGraph()
    await boot(v1, 'V1')
    const { create, edit, field } = writtenByKind[kind]
    const id = create()
    await settleWrites()
    await vi.waitFor(() => expect(intentOf(kind, id)?.sent?.workspace).toBe('default/V1'), { timeout: 5_000 })
    const before = intentOf(kind, id)?.fieldMarks?.[field]?.revision ?? -1
    edit(id)
    await settleWrites()
    await vi.waitFor(() => {
      const mark = intentOf(kind, id)?.fieldMarks?.[field]
      expect(mark?.revision, 'typed again').toBeGreaterThan(before)
      expect(mark?.written).toBe(true)
    }, { timeout: 5_000 })
  })

  it('a SENT creation is released by a POSITIVE server answer for its carriers, never by a negative one', async () => {
    const server = { holds: false }
    const ask = vi.spyOn(durableSync, 'acknowledgeDurableDocumentHeads').mockImplementation(async (documents) =>
      documents.map(({ documentId }) => ({ documentId, durable: server.holds })))
    const v1 = versionGraph()
    await boot(v1, 'V1')
    const diagramId = addDiagram('Sent')
    await settleWrites()
    await vi.waitFor(() => expect(intentOf('diagram', diagramId)?.sent?.workspace).toBe('default/V1'), { timeout: 5_000 })
    const calls = ask.mock.calls.length
    await vi.waitFor(() => expect(ask.mock.calls.length).toBeGreaterThan(calls + 3), { timeout: 8_000 })
    expect(intentOf('diagram', diagramId)?.sent, 'released on a negative answer').toBeDefined()
    server.holds = true
    await vi.waitFor(() => expect(intentOf('diagram', diagramId), 'never released on a positive answer').toBeUndefined(), { timeout: 8_000 })
  })

  it('a binding frame naming a new default withholds the unconfirmed documents synchronously, before the handshake', async () => {
    const v1 = versionGraph()
    await boot(v1, 'V1')
    addDiagram('Unsynced when the default moved')
    await settleWrites()
    const { __bridgeDurableHeadDocumentIdsForTest } = await import('./bridge')
    await vi.waitFor(() => expect(__bridgeDurableHeadDocumentIdsForTest()).toContain(v1.shard.documentId), { timeout: 5_000 })
    expect(repoModule.activeDocumentShare.isWithheld(v1.shard.documentId), 'void-run guard').toBe(false)
    const reload = vi.spyOn(switchModule, 'reloadWorkspace').mockResolvedValue(undefined as never)
    vi.spyOn(repoModule, 'askCurrentVersion').mockResolvedValue('V2')
    noteWorkspaceBinding({ landscapeId: 'default', versionId: 'V2' }, {})
    // No await between the frame and this read: the handshake follows the frame.
    expect(repoModule.activeDocumentShare.isWithheld(v1.shard.documentId), 'the old version\'s shard stayed on the socket').toBe(true)
    await vi.waitFor(() => expect(reload).toHaveBeenCalled())
  })

  it('what was written just before the follow, still in the write debounce, is carried too', async () => {
    // The stop writes it into V1's documents: they must still be named V1's
    // then, or the next session takes them for its own and nothing carries them.
    const v1 = versionGraph()
    const v2 = versionGraph()
    await boot(v1, 'V1')
    const make = (name: string) => useModelStore.getState().addObject({
      type: 'system', name, position: { x: 0, y: 0 }, size: { width: 200, height: 100 },
    } as any)
    // An earlier edit: the documents the stop writes into are loaded.
    const first = make('Written before')
    await vi.waitFor(() => expect(intentOf('object', first)?.sent?.workspace).toBe('default/V1'), { timeout: 5_000 })
    let answer: (versionId: string) => void = () => undefined
    vi.spyOn(repoModule, 'askCurrentVersion').mockImplementation(() => new Promise((resolve) => { answer = resolve }))
    const route = vi.spyOn(repoModule, 'routeWorkspaceNetwork')
    let withheldAtTheRoute: boolean | undefined
    route.mockImplementation(async () => { withheldAtTheRoute ??= repoModule.activeDocumentShare.isWithheld(v1.connectionHead.documentId) })
    vi.spyOn(repoModule, 'getRootHandle').mockImplementation(async () => {
      rememberResolvedWorkspace(REF, { landscapeId: 'default', versionId: 'V2' }, { from: 'root-fetch', rootUrl: v2.root.url })
      return v2.root as any
    })
    vi.spyOn(repoModule, 'findModelMetaHandle').mockResolvedValue(v2.meta as any)
    vi.spyOn(repoModule, 'getRegistryShardHandles').mockResolvedValue([v2.shard] as any)
    noteWorkspaceBinding({ landscapeId: 'default', versionId: 'V2' }, {})
    const late = make('Written as the tab leaves')
    // The first write of the session into this document: only the stop makes it
    // owed, after everything owed before was withheld.
    const link = useModelStore.getState().addConnection({ sourceId: first, targetId: late, label: 'late link' } as any)
    expect(read(v1.objectHead).objects[late], 'void-run guard: already written').toBeUndefined()
    answer('V2')
    await vi.waitFor(() => expect(read(v2.objectHead).objects[late]?.name, 'lost with the follow').toBe('Written as the tab leaves'), { timeout: 10_000 })
    await vi.waitFor(() => expect(read(v2.connectionHead).connections[link]?.label, 'the link was lost').toBe('late link'), { timeout: 10_000 })
    expect(read(v1.objectHead).objects[late], 'void-run guard: the stop did not write it').toBeTruthy()
    expect(read(v1.connectionHead).connections[link], 'void-run guard: the stop did not write the link').toBeTruthy()
    expect(withheldAtTheRoute, 'the old version’s document met the new socket').toBe(true)
    const { __bridgeDurableHeadDocumentIdsForTest } = await import('./bridge')
    expect(__bridgeDurableHeadDocumentIdsForTest(), 'waits for a server that will refuse it').not.toContain(v1.objectHead.documentId)
  })

  describe('what is typed while the tab waits: written where V2 kept the value, else offered back', () => {
    /** An object the fork copied into V2, then a wait, then `names` typed with
     * a pause after each: every pause is a write, which moves the last state
     * the session wrote. */
    async function typedDuringTheWait(inV2: string, names: string[], confirmedBefore?: string, connected?: 'V1 answers' | 'V1 is silent' | 'V1 cannot tell') {
      const v1 = versionGraph()
      const v2 = versionGraph()
      await boot(v1, 'V1')
      const id = useModelStore.getState().addObject({
        type: 'system', name: 'Original', description: 'kept', position: { x: 0, y: 0 }, size: { width: 200, height: 100 },
      } as any)
      await vi.waitFor(() => expect(intentOf('object', id)?.sent?.workspace).toBe('default/V1'), { timeout: 5_000 })
      const { seedObjectForEdit } = await import('./bridge')
      const type = async (patch: Record<string, string>) => {
        // What the side panel does when it opens on an object outside the window.
        seedObjectForEdit(JSON.parse(JSON.stringify(read(v1.objectHead).objects[id])))
        useModelStore.getState().updateObject(id, patch as any)
        await vi.waitFor(() => expect(read(v1.objectHead).objects[id]).toMatchObject(patch), { timeout: 5_000 })
      }
      if (confirmedBefore) await type({ description: confirmedBefore })
      const copied = JSON.parse(JSON.stringify(read(v1.objectHead).objects[id]))
      // The server confirmed it: nothing of it is owed any more.
      pendingEntityIntents.releaseSent(KEY, 'default/V1', () => true)
      v2.objectHead.change((doc: any) => { doc.objects[id] = { ...copied, name: inV2, description: 'a colleague’s' } })
      let answer: (versionId: string) => void = () => undefined
      vi.spyOn(repoModule, 'askCurrentVersion').mockImplementation(() => new Promise((resolve) => { answer = resolve }))
      vi.spyOn(repoModule, 'getRootHandle').mockImplementation(async () => {
        rememberResolvedWorkspace(REF, { landscapeId: 'default', versionId: 'V2' }, { from: 'root-fetch', rootUrl: v2.root.url })
        return v2.root as any
      })
      vi.spyOn(repoModule, 'findModelMetaHandle').mockResolvedValue(v2.meta as any)
      vi.spyOn(repoModule, 'getRegistryShardHandles').mockResolvedValue([v2.shard] as any)
      noteWorkspaceBinding({ landscapeId: 'default', versionId: 'V2' }, {})
      if (connected) {
        vi.spyOn(repo, 'peers', 'get').mockReturnValue([peer])
        const ask = vi.spyOn(durableSync, 'acknowledgeDurableDocumentHeads')
        if (connected === 'V1 answers') ask.mockImplementation(async (documents) => documents.map(({ documentId }) => ({ documentId, durable: false, missing: true })))
        // A load past the server's ceiling, an eviction: `false` with no proof.
        else if (connected === 'V1 cannot tell') ask.mockImplementation(async (documents) => documents.map(({ documentId }) => ({ documentId, durable: false })))
        else ask.mockRejectedValue(new TypeError('Failed to fetch'))
      }
      for (const name of names) await type({ name })
      if (connected) expect(intentOf('object', id)?.typedOffline, 'void-run guard').toBeUndefined()
      answer('V2')
      if (inV2 !== 'Original') {
        // V2 holds the name otherwise (a colleague, or V1 moved after the
        // copy): V2's stays (the field-merge rule) and the typed one is offered (the re-apply rule),
        // also where V1 could not be asked (the loss at the cut).
        await offeredBack(id, 'name', names.at(-1), inV2)
        expect(read(v2.objectHead).objects[id].name, 'the new version keeps its value').toBe(inV2)
        expect(read(v2.objectHead).objects[id].description, 'a field the user did not touch').toBe('a colleague’s')
        return
      }
      await vi.waitFor(() => expect(read(v2.objectHead).objects[id].name, 'typed during the wait, then dropped').toBe(names.at(-1)), { timeout: 12_000 })
      expect(read(v2.objectHead).objects[id].description, 'a field the user did not touch').toBe('a colleague’s')
      expect(useEpochOverridesStore.getState().rows, 'nothing to offer when V2 kept the value').toEqual([])
    }

    it('typed with pauses', () => typedDuringTheWait('Original', ['Paym', 'Payment', 'Payment API']), 20_000)
    it('next to a field this user had typed and the server confirmed', () => typedDuringTheWait('Older name', ['Payment API'], 'confirmed'), 20_000)
    it('typed just before the cut was noticed: V1 says it never got it', () =>
      typedDuringTheWait('Older name', ['Payment API'], undefined, 'V1 answers'), 25_000)
    it('typed just before the cut was noticed, and V1 cannot say', () =>
      typedDuringTheWait('Older name', ['Payment API'], undefined, 'V1 is silent'), 25_000)
    it('typed just before the cut was noticed, and V1 answers only "not durable"', () =>
      typedDuringTheWait('Older name', ['Payment API'], undefined, 'V1 cannot tell'), 25_000)
    it('a field that had changed in V1 after the copy', () => typedDuringTheWait('Older name', ['Payment API']), 20_000)
  })

  // QA lens, the default-version placement work v21: a field typed while connected, in the write debounce when the
  // binding frame arrives. The stop writes it into V1's documents after the
  // socket is detached: V1 can never have received it. V1 answers « missing »
  // for every carrier it is asked about.
  it.each([['V1 answers missing'], ['V1 is silent']])('a field typed connected just before the frame, still in the write debounce, is offered back (QA lens, %s)', async (how) => {
    // What the frame persists, synchronously (QA X7: a reload between the
    // frame and the carry must find the field typed offline).
    const base = createMemoryKvStore()
    const writes: unknown[] = []
    const set = base.set
    base.set = async (key, value) => { writes.push(value); return set(key, value) }
    __setWorkspaceKvBaseForTest(base)
    const v1 = versionGraph()
    const v2 = versionGraph()
    await boot(v1, 'V1')
    const id = useModelStore.getState().addObject({
      type: 'system', name: 'Original', description: 'kept', position: { x: 0, y: 0 }, size: { width: 200, height: 100 },
    } as any)
    await vi.waitFor(() => expect(intentOf('object', id)?.sent?.workspace).toBe('default/V1'), { timeout: 5_000 })
    pendingEntityIntents.releaseSent(KEY, 'default/V1', () => true)
    const copied = JSON.parse(JSON.stringify(read(v1.objectHead).objects[id]))
    // The fork copied a name V1 changed afterwards (the residual's third condition).
    v2.objectHead.change((doc: any) => { doc.objects[id] = { ...copied, name: 'Older name', description: 'a colleague’s' } })
    let answer: (versionId: string) => void = () => undefined
    vi.spyOn(repoModule, 'askCurrentVersion').mockImplementation(() => new Promise((resolve) => { answer = resolve }))
    vi.spyOn(repoModule, 'getRootHandle').mockImplementation(async () => {
      rememberResolvedWorkspace(REF, { landscapeId: 'default', versionId: 'V2' }, { from: 'root-fetch', rootUrl: v2.root.url })
      return v2.root as any
    })
    vi.spyOn(repoModule, 'findModelMetaHandle').mockResolvedValue(v2.meta as any)
    vi.spyOn(repoModule, 'getRegistryShardHandles').mockResolvedValue([v2.shard] as any)
    const peers = vi.spyOn(repo, 'peers', 'get').mockReturnValue([peer])
    const ask = vi.spyOn(durableSync, 'acknowledgeDurableDocumentHeads')
    if (how === 'V1 answers missing') ask.mockImplementation(async (documents) => documents.map(({ documentId }) => ({ documentId, durable: false, missing: true })))
    else ask.mockRejectedValue(new TypeError('Failed to fetch'))
    const { seedObjectForEdit } = await import('./bridge')
    seedObjectForEdit(JSON.parse(JSON.stringify(read(v1.objectHead).objects[id])))
    useModelStore.getState().updateObject(id, { name: 'Payment API' } as any)
    expect(intentOf('object', id)?.typedOffline, 'void-run guard: typed while connected').toBeUndefined()
    expect(read(v1.objectHead).objects[id].name, 'void-run guard: still in the debounce').toBe('Original')
    // The frame: the tab detaches; nothing more reaches V1's server.
    peers.mockReturnValue([])
    noteWorkspaceBinding({ landscapeId: 'default', versionId: 'V2' }, {})
    await vi.waitFor(() => expect(writes.some((value) => Array.isArray(value)
      && value.some((record: any) => record.id === id && record.texts?.name?.value === 'Payment API')), 'persisted before the carry').toBe(true))
    answer('V2')
    await offeredBack(id, 'name', 'Payment API', 'Older name')
    expect(read(v1.objectHead).objects[id].name, 'void-run guard: the stop wrote it into V1 locally').toBe('Payment API')
    expect(read(v2.objectHead).objects[id].name, 'V2 keeps its value (the field-merge rule)').toBe('Older name')
    expect(read(v2.objectHead).objects[id].description).toBe('a colleague’s')
  }, 30_000)

  it.each([
    ['a deletion marker', true], ['an absence the server proves', false],
  ])('a connection drawn during the wait is not carried when its end is gone from V2: %s', async (_how, marked) => {
    const v1 = versionGraph()
    const v2 = versionGraph()
    await boot(v1, 'V1')
    const add = (name: string) => useModelStore.getState().addObject({
      type: 'system', name, position: { x: 0, y: 0 }, size: { width: 200, height: 100 },
    } as any)
    const [from, kept, gone] = ['From', 'Kept', 'Gone'].map(add)
    await vi.waitFor(() => expect(intentOf('object', gone)?.sent?.workspace).toBe('default/V1'), { timeout: 5_000 })
    pendingEntityIntents.releaseSent(KEY, 'default/V1', () => true)
    v2.objectHead.change((doc: any) => {
      // With the server to ask, `kept` is known to it alone.
      for (const id of marked ? [from, kept] : [from]) doc.objects[id] = JSON.parse(JSON.stringify(read(v1.objectHead).objects[id]))
    })
    if (marked) v2.meta.change((doc: any) => { doc.deletedObjectIds.push(gone) })
    if (!marked) localStorage.setItem('maplespire:serverReadModel', 'true')
    const { __setServerFetchForTest } = await import('../modelQuery/server')
    __setServerFetchForTest(async (_url, init) => {
      const { objects: asked } = JSON.parse(String(init?.body)) as { objects: string[] }
      if (marked) throw new TypeError('Failed to fetch')
      return new Response(JSON.stringify({ landscapeId: 'default', versionId: 'V2', absenceProvable: true, connections: {}, batches: {},
        objects: asked.includes(kept) ? { [kept]: read(v1.objectHead).objects[kept] } : {} }))
    })
    try {
      let answer: (versionId: string) => void = () => undefined
      vi.spyOn(repoModule, 'askCurrentVersion').mockImplementation(() => new Promise((resolve) => { answer = resolve }))
      vi.spyOn(repoModule, 'getRootHandle').mockImplementation(async () => {
        rememberResolvedWorkspace(REF, { landscapeId: 'default', versionId: 'V2' }, { from: 'root-fetch', rootUrl: v2.root.url })
        return v2.root as any
      })
      vi.spyOn(repoModule, 'findModelMetaHandle').mockResolvedValue(v2.meta as any)
      vi.spyOn(repoModule, 'getRegistryShardHandles').mockResolvedValue([v2.shard] as any)
      noteWorkspaceBinding({ landscapeId: 'default', versionId: 'V2' }, {})
      const draw = (toId: string) => useModelStore.getState().addConnection({ fromId: from, toId, label: 'drawn while waiting' } as any)
      const [sound, orphan] = [draw(kept), draw(gone)]
      expect(intentOf('connection', sound)?.typed).toContain('label')
      await vi.waitFor(() => expect(read(v1.connectionHead).connections[orphan], 'void-run guard').toBeTruthy(), { timeout: 5_000 })
      answer('V2')
      await vi.waitFor(() => expect(read(v2.connectionHead).connections[sound]?.label).toBe('drawn while waiting'), { timeout: 8_000 })
      await settleWrites()
      expect(read(v2.connectionHead).connections[orphan], 'it hangs from nothing').toBeUndefined()
    } finally { __setServerFetchForTest(null) }
  }, 20_000)

  it('a durability answer during the wait does not say « Synced »: the sync socket is closed', async () => {
    const v1 = versionGraph()
    await boot(v1, 'V1')
    addDiagram('Owed')
    await settleWrites()
    const ask = vi.spyOn(durableSync, 'acknowledgeDurableDocumentHeads').mockImplementation(async (documents) =>
      documents.map(({ documentId }) => ({ documentId, durable: true })))
    vi.spyOn(repoModule, 'askCurrentVersion').mockResolvedValue('V1')
    noteWorkspaceBinding({ landscapeId: 'default', versionId: 'V2' }, {})
    await vi.waitFor(() => expect(useAutomergeStatus.getState().status).toBe('offline'))
    ask.mockClear()
    addDiagram('Owed too')
    await vi.waitFor(() => expect(ask).toHaveBeenCalled(), { timeout: 8_000 })
    await settleWrites()
    expect(useAutomergeStatus.getState().status).toBe('offline')
    // Nor does the next edit believe the socket is open: « Saving » would promise one.
    ask.mockImplementation(() => new Promise(() => undefined))
    const said = new Set<string>()
    const stopListening = useAutomergeStatus.subscribe((state) => { said.add(state.status) })
    addDiagram('Owed after the answer')
    await settleWrites()
    stopListening()
    expect([...said].filter((status) => status !== 'offline')).toEqual([])
  }, 15_000)

  it('an edit made offline is an ordinary one again once the socket names its version', async () => {
    const v1 = versionGraph()
    await boot(v1, 'V1')
    // Objects and connections no longer need that mark.
    const id = addDiagram('Made offline')
    await vi.waitFor(() => expect(intentOf('diagram', id)?.typedOffline, 'void-run guard').toBeDefined())
    noteWorkspaceBinding({ landscapeId: 'default', versionId: 'V1' }, {})
    expect(intentOf('diagram', id)).toBeDefined()
    expect(intentOf('diagram', id)?.typedOffline).toBeUndefined()
  })

  it('a follow whose root cannot be read lands on the version it left, and says so', async () => {
    const v1 = versionGraph()
    await boot(v1, 'V1')
    vi.spyOn(repoModule, 'askCurrentVersion').mockResolvedValue('V2')
    const root = vi.spyOn(repoModule, 'getRootHandle').mockImplementation(async () => {
      rememberResolvedWorkspace(REF, { landscapeId: 'default', versionId: 'V1' }, { from: 'root-cache', rootUrl: v1.root.url } as any)
      return v1.root as any
    })
    root.mockClear()
    noteWorkspaceBinding({ landscapeId: 'default', versionId: 'V2' }, {})
    await vi.waitFor(() => expect(root).toHaveBeenCalled(), { timeout: 5_000 })
    await vi.waitFor(() => expect(useAutomergeStatus.getState().heldVersion, 'V1 is called the default').toMatchObject({ versionId: 'V1' }), { timeout: 5_000 })
    expect(useAutomergeStatus.getState().workspaceRepointNotice?.reason).toBe('server-unreachable')
  }, 15_000)

  it('an OBJECT created offline in V1 is carried into V2\'s overlay', async () => {
    const v1 = versionGraph()
    await boot(v1, 'V1')
    const objectId = useModelStore.getState().addObject({
      type: 'system', name: 'Made offline', position: { x: 0, y: 0 }, size: { width: 200, height: 100 },
    } as any)
    await settleWrites()
    await vi.waitFor(() => expect(read(v1.objectHead).objects[objectId]).toBeTruthy(), { timeout: 5_000 })
    await vi.waitFor(() => expect(intentOf('object', objectId)?.sent?.workspace).toBe('default/V1'), { timeout: 5_000 })
    await stop()

    const v2 = versionGraph()
    await boot(v2, 'V2')
    await settleWrites()
    await vi.waitFor(() => expect(read(v2.objectHead).objects[objectId]?.name).toBe('Made offline'), { timeout: 10_000 })
  })

  it('a creation the replay finds SATISFIED in V1\'s local shard goes SENT, so a later repoint still carries it', async () => {
    // Session 1 wrote the meta into V1's shard, and the journal still holds
    // the creation PENDING — what a crash between the shard write and its
    // mark leaves (constructed: the mark is replaced by a newer pending copy).
    const v1 = versionGraph()
    await boot(v1, 'V1')
    const diagramId = addDiagram('Satisfied locally')
    await settleWrites()
    await vi.waitFor(() => expect(intentOf('diagram', diagramId)?.sent?.workspace).toBe('default/V1'), { timeout: 5_000 })
    await stop()
    const { sent: _sent, ...unmarked } = intentOf('diagram', diagramId)!
    pendingEntityIntents.hydrate(KEY, [{ ...unmarked, recordedAt: unmarked.recordedAt + 1 } as any])
    expect(read(v1.shard).diagrams[diagramId], 'void-run guard: the meta is in V1\'s shard').toBeTruthy()
    expect(intentOf('diagram', diagramId), 'void-run guard: pending again').toBeDefined()
    expect(intentOf('diagram', diagramId)?.sent).toBeUndefined()

    // Session 2 reopens V1 (a reload, offline): the replay finds the meta there.
    await boot(v1, 'V1')
    await settleWrites()
    await vi.waitFor(() => expect(intentOf('diagram', diagramId)?.sent?.workspace, 'the satisfied creation was forgotten on a local fact').toBe('default/V1'), { timeout: 5_000 })
    await stop()

    // The default moved: V2 gets it.
    const v2 = versionGraph()
    await boot(v2, 'V2')
    await settleWrites()
    await vi.waitFor(() => expect(read(v2.shard).diagrams[diagramId]?.docUrl).toBeTruthy(), { timeout: 10_000 })
  })

  it('the carry happens when the journal hydrates BEFORE the root resolves (the partition is the last one in)', async () => {
    const v1 = versionGraph()
    await boot(v1, 'V1')
    const diagramId = addDiagram('Carried, root slow')
    await settleWrites()
    await vi.waitFor(() => expect(intentOf('diagram', diagramId)?.sent?.workspace).toBe('default/V1'), { timeout: 5_000 })
    await stop()

    const v2 = versionGraph()
    await boot(v2, 'V2', 300)
    await settleWrites()
    await vi.waitFor(() => expect(read(v2.shard).diagrams[diagramId]?.docUrl).toBeTruthy(), { timeout: 10_000 })
  })

  // Measured in the browser on develop, two tabs on the Model Objects page
  //: the capture recorded an edit against a value older than the one
  // this tab had just written (then written over the new version unreviewed),
  // and journaled a colleague's object from a stale store as its own edit.
  // The write-back over the old version is shown here, not in the browser.
  // G1: for up to 6 s after
  // a repoint the server binds a reconnecting socket to the OLD default again,
  // so an edit made offline is delivered there and confirmed. Forgotten then,
  // it was in no version the tab followed: badge « ready », nothing offered.
  // The tab asks about its documents' version BY NAME (`readWorkspaceRef`), so
  // the fake below answers as the server does: the default only to `default=1`.
  describe('what the old default confirms after the default moved (G1)', () => {
    const fetchMock = vi.mocked(apiFetch)
    let previous: ReturnType<typeof fetchMock.getMockImplementation>
    beforeEach(() => { previous = fetchMock.getMockImplementation() })
    afterEach(() => { if (previous) fetchMock.mockImplementation(previous) })

    /** The durable-heads endpoint: `durable` (default: every document); to an
     * ask with `default=1`, the landscape's default is `defaultVersionId`. */
    function server(defaultVersionId: string | (() => string), durable: (query: URLSearchParams) => boolean = () => true) {
      const asks: URLSearchParams[] = []
      fetchMock.mockImplementation(async (input, init) => {
        if (!String(input).includes('/api/automerge/durable-heads')) throw new TypeError('Failed to fetch')
        const query = new URL(String(input), 'http://test').searchParams
        asks.push(query)
        const { documents } = JSON.parse(String(init?.body)) as { documents: Array<{ documentId: string }> }
        return new Response(JSON.stringify({
          documents: documents.map(({ documentId }) => ({ documentId, durable: durable(query) })),
          ...(query.get('default') === '1' ? { defaultVersionId: typeof defaultVersionId === 'string' ? defaultVersionId : defaultVersionId() } : {}),
        }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      })
      return { asks }
    }

    it('a tab on `current` keeps it, and the follow carries it', async () => {
      const { asks } = server('V2')
      const v1 = versionGraph()
      await boot(v1, 'V1')
      const diagramId = addDiagram('Confirmed by V1 after the default moved')
      await settleWrites()
      await vi.waitFor(() => expect(intentOf('diagram', diagramId), 'forgotten on V1’s confirmation').toMatchObject({ heldIn: 'default/V1' }), { timeout: 8_000 })
      expect(asks.some((query) => query.get('versionId') === 'V1' && query.get('default') === '1'), 'void-run guard: asked V1 by name, with default=1').toBe(true)
      expect(pendingEntityIntents.requeueSent(KEY, 'default/V2'), 'the follow carries it').toContain(`diagram:${diagramId}`)
    })

    it('control: the default has not moved — released, nothing kept', async () => {
      const { asks } = server('V1')
      const v1 = versionGraph()
      await boot(v1, 'V1')
      const diagramId = addDiagram('Confirmed by V1, still the default')
      await settleWrites()
      await vi.waitFor(() => expect(intentOf('diagram', diagramId), 'void-run guard: released').toBeUndefined(), { timeout: 8_000 })
      expect(asks.some((query) => query.get('default') === '1')).toBe(true)
      expect(pendingEntityIntents.heldCount(KEY)).toBe(0)
    })

    const make = (name: string) => useModelStore.getState().addObject({
      type: 'system', name, position: { x: 0, y: 0 }, size: { width: 200, height: 100 },
    } as any)

    it('the follow comes before any release round: what V1 confirmed after the move is carried, not forgotten (correctness B-1)', async () => {
      // The session's own rounds (default=1) hear « not durable yet »; the
      // carry's question about V1 (named, no default=1) hears « durable ». So
      // no release round can keep the record before the follow: only the
      // hold the stop ended can, if the carry still honours it.
      const { asks } = server('V2', (query) => query.get('default') !== '1')
      const v1 = versionGraph()
      const v2 = versionGraph()
      await boot(v1, 'V1')
      const id = make('Typed after the default moved')
      await vi.waitFor(() => expect(intentOf('object', id)?.sent?.workspace).toBe('default/V1'), { timeout: 5_000 })
      await vi.waitFor(() => expect(pendingEntityIntents.holdingFor(KEY), 'void-run guard: the hold is set').toBe('default/V1'), { timeout: 8_000 })
      expect(pendingEntityIntents.heldCount(KEY), 'void-run guard: no release round kept it').toBe(0)
      vi.spyOn(repoModule, 'askCurrentVersion').mockResolvedValue('V2' as never)
      vi.spyOn(repoModule, 'getRootHandle').mockImplementation(async () => {
        rememberResolvedWorkspace(REF, { landscapeId: 'default', versionId: 'V2' }, { from: 'root-fetch', rootUrl: v2.root.url })
        return v2.root as any
      })
      vi.spyOn(repoModule, 'findModelMetaHandle').mockResolvedValue(v2.meta as any)
      vi.spyOn(repoModule, 'getRegistryShardHandles').mockResolvedValue([v2.shard] as any)
      noteWorkspaceBinding({ landscapeId: 'default', versionId: 'V2' }, {})
      await vi.waitFor(() => expect(read(v2.objectHead).objects[id]?.name, 'forgotten at the follow').toBe('Typed after the default moved'), { timeout: 10_000 })
      expect(asks.some((query) => query.get('versionId') === 'V1' && query.get('default') === null), 'void-run guard: the carry asked V1').toBe(true)
      expect(pendingEntityIntents.holdingFor(KEY), 'the follow’s hold outlived its carry').toBeNull()
    })

    it('the default back on V1 before any follow forgets what was kept and keeps nothing more (architect A1)', async () => {
      let current = 'V2'
      server(() => current)
      const v1 = versionGraph()
      await boot(v1, 'V1')
      const first = make('Confirmed while V2 was the default')
      await vi.waitFor(() => expect(pendingEntityIntents.heldCount(KEY), 'void-run guard: kept').toBe(1), { timeout: 8_000 })
      current = 'V1'
      const second = make('Confirmed once V1 is the default again')
      await vi.waitFor(() => expect(intentOf('object', second), 'released').toBeUndefined(), { timeout: 8_000 })
      expect(pendingEntityIntents.heldCount(KEY)).toBe(0)
      expect(pendingEntityIntents.holdingFor(KEY)).toBeNull()
      expect(intentOf('object', first)).toBeUndefined()
    })

    it('a tab opened on V1 by name keeps writing V1, never asks for the default, never keeps anything for V2', async () => {
      const NAMED: WorkspaceRef = { landscapeId: 'default', versionId: 'V1' }
      const NAMED_KEY = workspaceRefKey(NAMED)
      setActiveWorkspaceRef(NAMED)
      const { asks } = server('V2')
      const v1 = versionGraph()
      vi.spyOn(repoModule, 'getRootHandle').mockImplementation(async () => {
        rememberResolvedWorkspace(NAMED, { landscapeId: 'default', versionId: 'V1' }, { from: 'root-fetch', rootUrl: v1.root.url })
        return v1.root as any
      })
      vi.spyOn(repoModule, 'findModelMetaHandle').mockResolvedValue(v1.meta as any)
      vi.spyOn(repoModule, 'getRegistryShardHandles').mockResolvedValue([v1.shard] as any)
      vi.spyOn(repoModule, 'getModelShardHandles').mockResolvedValue([] as any)
      const { startBridge } = await import('./bridge')
      await startBridge(NAMED)
      const diagramId = addDiagram('Written in V1 on purpose')
      await settleWrites()
      await vi.waitFor(() => expect(pendingEntityIntents.folded(NAMED_KEY).find((intent) => intent.id === diagramId), 'released in V1').toBeUndefined(), { timeout: 8_000 })
      expect(asks.length, 'void-run guard: the server was asked').toBeGreaterThan(0)
      expect(asks.some((query) => query.get('default') === '1'), 'a named tab asked for the default').toBe(false)
      expect(pendingEntityIntents.heldCount(NAMED_KEY), 'kept for a version this tab does not follow').toBe(0)
    })

    // Freeze 5 (coordinator decision A, 18/12): the hold reaches the disk.
    // A reload between "the tab learned the default moved" and the follow,
    // with the round that would have kept B failing until then: a fresh
    // page's memory, the journal read back from the store.
    /** Held A, then B SENT to V1 with every later round failing, then a reload. */
    async function holdThenReload(): Promise<{ v1: Graph, a: string, b: string }> {
      server('V2')
      const v1 = versionGraph()
      await boot(v1, 'V1')
      const a = addDiagram('A, confirmed and held')
      await settleWrites()
      await vi.waitFor(() => expect(intentOf('diagram', a), 'void-run guard: held').toMatchObject({ heldIn: 'default/V1' }), { timeout: 8_000 })
      fetchMock.mockImplementation(async () => { throw new TypeError('Failed to fetch') })
      const b = addDiagram('B, sent to V1, round failed')
      await settleWrites()
      await vi.waitFor(() => expect(intentOf('diagram', b)?.sent?.workspace, 'void-run guard: B SENT in V1').toBe('default/V1'), { timeout: 5_000 })
      await stop()
      pendingEntityIntents.__forgetInMemoryForTest(KEY)
      expect(intentOf('diagram', b), 'void-run guard: a reload, nothing in memory').toBeUndefined()
      return { v1, a, b }
    }
    const holdLeft = (key: string) => pendingEntityIntents.serialize(key)
      .filter((record) => record.keptByHold === true || typeof record.heldIn === 'string').map((record) => record.id)

    it('QA3-P2: a record SENT to V1 after the tab learned of the move reaches V2 across a RELOAD, and no hold outlives the carry', async () => {
      const { v1, a, b } = await holdThenReload()
      server('V2')
      const v2 = versionGraph()
      await boot(v2, 'V2')
      await settleWrites()
      await vi.waitFor(() => expect(read(v2.shard).diagrams[a]?.docUrl, 'control: A carried').toBeTruthy(), { timeout: 10_000 })
      expect(read(v1.shard).diagrams[b]?.docUrl, 'void-run guard: B is in V1').toBeTruthy()
      await vi.waitFor(() => expect(read(v2.shard).diagrams[b]?.docUrl, 'B is in V1 only').toBeTruthy(), { timeout: 10_000 })
      expect(holdLeft(KEY), 'risk 2: no hold survives its use').toEqual([])
    }, 40_000)

    it('the stamp a default answer adds to a record SENT BEFORE it reaches the disk at once (freeze 5)', async () => {
      // V1 never confirms in this session: the record stays SENT, stamped only
      // by the answer. One diagram: no later write of the journal follows.
      let current = 'V1'
      server(() => current, () => false)
      const v1 = versionGraph()
      await boot(v1, 'V1')
      const id = addDiagram('Sent before the tab knew, never confirmed')
      await vi.waitFor(() => expect(intentOf('diagram', id)?.sent?.workspace, 'void-run guard: SENT in V1').toBe('default/V1'), { timeout: 5_000 })
      expect(intentOf('diagram', id)?.keptByHold, 'void-run guard: not stamped by markSent').toBeUndefined()
      current = 'V2'
      await vi.waitFor(() => expect(intentOf('diagram', id), 'void-run guard: stamped by the answer').toMatchObject({ keptByHold: true }), { timeout: 8_000 })
      // On the disk at once: a crash, unlike the stop below, writes nothing.
      const onDisk = async () => ((await durabilityKvStore().get<SerializedEntityIntent[]>(`pending-entity-intents:v5:tab:${entityIntentTabId}`)) ?? [])
        .find((record) => record.id === id)
      await vi.waitFor(async () => expect(await onDisk(), 'stamped on the disk before any stop').toMatchObject({ keptByHold: true }), { timeout: 3_000 })
      await stop()
      pendingEntityIntents.__forgetInMemoryForTest(KEY)
      // V1 has it after all, by the time the tab comes back on V2.
      server('V2')
      const v2 = versionGraph()
      await boot(v2, 'V2')
      await vi.waitFor(() => expect(read(v2.shard).diagrams[id]?.name, 'carried into V2').toBe('Sent before the tab knew, never confirmed'), { timeout: 10_000 })
      expect(holdLeft(KEY)).toEqual([])
    }, 40_000)

    it('an OFFLINE reload lands on V1 from the cached root while V2 is the default: the hold is kept, then carried (lens 5 B1)', async () => {
      const { v1, a, b } = await holdThenReload()
      // Offline: no server answers; the root is the one cached by an earlier session.
      fetchMock.mockImplementation(async () => { throw new TypeError('Failed to fetch') })
      vi.spyOn(repoModule, 'getRootHandle').mockImplementation(async () => {
        rememberResolvedWorkspace(REF, { landscapeId: 'default', versionId: 'V1' }, { from: 'root-cache', rootUrl: v1.root.url })
        return v1.root as any
      })
      vi.spyOn(repoModule, 'findModelMetaHandle').mockResolvedValue(v1.meta as any)
      vi.spyOn(repoModule, 'getRegistryShardHandles').mockResolvedValue([v1.shard] as any)
      vi.spyOn(repoModule, 'getModelShardHandles').mockResolvedValue([] as any)
      const { startBridge } = await import('./bridge')
      await startBridge(REF)
      await settleWrites()
      await settleWrites()
      expect(intentOf('diagram', a), 'A, kept for V2, survives the offline reload').toMatchObject({ heldIn: 'default/V1' })
      expect(intentOf('diagram', b), 'B, stamped, survives the offline reload').toMatchObject({ keptByHold: true })
      expect(pendingEntityIntents.holdingFor(KEY), 'held again until the server answers').toBe('default/V1')
      // Online again: V1 confirms B, the default is V2, the tab follows.
      server('V2')
      await vi.waitFor(() => expect(intentOf('diagram', b), 'B confirmed by V1, kept').toMatchObject({ heldIn: 'default/V1' }), { timeout: 10_000 })
      const v2 = versionGraph()
      vi.spyOn(repoModule, 'askCurrentVersion').mockResolvedValue('V2' as never)
      vi.spyOn(repoModule, 'getRootHandle').mockImplementation(async () => {
        rememberResolvedWorkspace(REF, { landscapeId: 'default', versionId: 'V2' }, { from: 'root-fetch', rootUrl: v2.root.url })
        return v2.root as any
      })
      vi.spyOn(repoModule, 'findModelMetaHandle').mockResolvedValue(v2.meta as any)
      vi.spyOn(repoModule, 'getRegistryShardHandles').mockResolvedValue([v2.shard] as any)
      noteWorkspaceBinding({ landscapeId: 'default', versionId: 'V2' }, {})
      await vi.waitFor(() => expect(read(v2.shard).diagrams[a]?.docUrl, 'A carried').toBeTruthy(), { timeout: 15_000 })
      await vi.waitFor(() => expect(read(v2.shard).diagrams[b]?.docUrl, 'B carried').toBeTruthy(), { timeout: 15_000 })
      expect(holdLeft(KEY), 'no hold outlives the carry').toEqual([])
    }, 60_000)

    it('risk 1: the default back on V1 at the reload — the hold read back is forgotten and nothing is carried', async () => {
      const { v1, a, b } = await holdThenReload()
      server('V1')
      await boot(v1, 'V1')
      await settleWrites()
      await vi.waitFor(() => expect(intentOf('diagram', b), 'B released in V1, where it is durable').toBeUndefined(), { timeout: 10_000 })
      expect(intentOf('diagram', a), 'A forgotten').toBeUndefined()
      expect(holdLeft(KEY)).toEqual([])
      expect(pendingEntityIntents.holdingFor(KEY)).toBeNull()
    }, 40_000)

    it('risk 1: V1 reopened BY NAME at the reload — the hold read back is forgotten and nothing is carried', async () => {
      const { v1, a, b } = await holdThenReload()
      const NAMED: WorkspaceRef = { landscapeId: 'default', versionId: 'V1' }
      const NAMED_KEY = workspaceRefKey(NAMED)
      setActiveWorkspaceRef(NAMED)
      server('V2')
      vi.spyOn(repoModule, 'getRootHandle').mockImplementation(async () => {
        rememberResolvedWorkspace(NAMED, { landscapeId: 'default', versionId: 'V1' }, { from: 'root-fetch', rootUrl: v1.root.url })
        return v1.root as any
      })
      vi.spyOn(repoModule, 'findModelMetaHandle').mockResolvedValue(v1.meta as any)
      vi.spyOn(repoModule, 'getRegistryShardHandles').mockResolvedValue([v1.shard] as any)
      vi.spyOn(repoModule, 'getModelShardHandles').mockResolvedValue([] as any)
      const { startBridge } = await import('./bridge')
      await startBridge(NAMED)
      await settleWrites()
      const mine = (id: string) => pendingEntityIntents.folded(NAMED_KEY).find((intent) => intent.id === id)
      await vi.waitFor(() => expect(mine(b), 'B released in V1').toBeUndefined(), { timeout: 10_000 })
      expect(mine(a), 'A forgotten').toBeUndefined()
      expect(holdLeft(NAMED_KEY)).toEqual([])
    }, 40_000)
  })

  describe('the capture baseline (stale baseline, measured in the browser)', () => {
    // a later change (pre-existing, measured by the default-version carry work QA lens 2 on develop as on the default-version carry work:
    // 7 of 7 in the browser): a dirty id adopts no remote value, and the next
    // write once re-expressed the whole object from the store.
    it('a colleague rename landing while this tab has an unwritten edit of ANOTHER field survives the flush', async () => {
      const v1 = versionGraph()
      await boot(v1, 'V1')
      const mine = useModelStore.getState().addObject({ type: 'system', name: 'Mine', description: '', position: { x: 0, y: 0 }, size: { width: 200, height: 100 } } as any)
      await vi.waitFor(() => expect(read(v1.objectHead).objects[mine]?.name).toBe('Mine'), { timeout: 5_000 })
      const { seedObjectForEdit } = await import('./bridge')
      seedObjectForEdit(JSON.parse(JSON.stringify(read(v1.objectHead).objects[mine])))
      useModelStore.setState({ selectedItems: [{ type: 'object', id: mine }] } as any)
      await settleWrites()
      useModelStore.getState().updateObject(mine, { description: 'typed here' } as any)
      v1.objectHead.change((doc: any) => { doc.objects[mine].name = 'renamed by a colleague' })
      await vi.waitFor(() => expect(read(v1.objectHead).objects[mine].description).toBe('typed here'), { timeout: 5_000 })
      await settleWrites()
      expect(read(v1.objectHead).objects[mine].name, 'the colleague rename was written over by the flush').toBe('renamed by a colleague')
      // And this tab sees it, with its own typing kept, without a reload.
      expect(useModelStore.getState().objects.find((o) => o.id === mine), 'the store took the rename and kept the typing')
        .toMatchObject({ name: 'renamed by a colleague', description: 'typed here' })
    })

    it('a colleague description landing while this tab has an unwritten LABEL edit of the same connection survives the flush', async () => {
      const v1 = versionGraph()
      await boot(v1, 'V1')
      const from = useModelStore.getState().addObject({ type: 'system', name: 'A', description: '', position: { x: 0, y: 0 }, size: { width: 200, height: 100 } } as any)
      const to = useModelStore.getState().addObject({ type: 'system', name: 'B', description: '', position: { x: 300, y: 0 }, size: { width: 200, height: 100 } } as any)
      const link = useModelStore.getState().addConnection({ fromId: from, toId: to, label: 'drawn' } as any)
      await vi.waitFor(() => expect(read(v1.connectionHead).connections[link]?.label).toBe('drawn'), { timeout: 5_000 })
      await settleWrites()
      { const { seedConnectionForEdit } = await import('./bridge'); seedConnectionForEdit(JSON.parse(JSON.stringify(read(v1.connectionHead).connections[link]))) }
      useModelStore.setState({ selectedItems: [{ type: 'connection', id: link }] } as any)
      await settleWrites()
      useModelStore.getState().updateConnection(link, { label: 'typed here' } as any)
      v1.connectionHead.change((doc: any) => { doc.connections[link].description = 'described by a colleague' })
      await vi.waitFor(() => expect(read(v1.connectionHead).connections[link].label).toBe('typed here'), { timeout: 5_000 })
      await settleWrites()
      expect(read(v1.connectionHead).connections[link].description, 'the colleague description was written over').toBe('described by a colleague')
      expect(useModelStore.getState().connections.find((c) => c.id === link)).toMatchObject({ label: 'typed here', description: 'described by a colleague' })
    })

    it('a colleague write this tab has NOT received yet (its known server value is behind) is not written back by the flush', async () => {
      const v1 = versionGraph()
      // Hold back the bridge's change listener on the overlay head while the
      // gate is closed: the document then holds a colleague's rename the tab
      // has not seen — the window `planFieldScopedWrite` exists for.
      let gate = false
      const held: Array<() => void> = []
      const realOn = v1.objectHead.on.bind(v1.objectHead)
      vi.spyOn(v1.objectHead, 'on').mockImplementation(((event: string, fn: (...args: any[]) => void) =>
        realOn(event as any, (event === 'change'
          ? (...args: any[]) => { if (gate) held.push(() => fn(...args)); else fn(...args) }
          : fn) as any)) as any)
      await boot(v1, 'V1')
      const mine = useModelStore.getState().addObject({ type: 'system', name: 'Mine', description: '', position: { x: 0, y: 0 }, size: { width: 200, height: 100 } } as any)
      await vi.waitFor(() => expect(read(v1.objectHead).objects[mine]?.name).toBe('Mine'), { timeout: 5_000 })
      { const { seedObjectForEdit } = await import('./bridge'); seedObjectForEdit(JSON.parse(JSON.stringify(read(v1.objectHead).objects[mine]))) }
      useModelStore.setState({ selectedItems: [{ type: 'object', id: mine }] } as any)
      await settleWrites()
      gate = true
      useModelStore.getState().updateObject(mine, { description: 'typed here' } as any)
      v1.objectHead.change((doc: any) => { doc.objects[mine].name = 'renamed after the last arrival' })
      await vi.waitFor(() => expect(read(v1.objectHead).objects[mine].description).toBe('typed here'), { timeout: 5_000 })
      await settleWrites()
      expect(held.length, 'void-run guard: the listener was really held back').toBeGreaterThan(0)
      expect(read(v1.objectHead).objects[mine].name, 'a field this tab did not change was written').toBe('renamed after the last arrival')
      gate = false
      for (const run of held.splice(0)) run()
      await settleWrites()
      expect(read(v1.objectHead).objects[mine]).toMatchObject({ name: 'renamed after the last arrival', description: 'typed here' })
      expect(useModelStore.getState().objects.find((o) => o.id === mine)?.name, 'adopted once the listener ran').toBe('renamed after the last arrival')
    })

    it('an entity a colleague DELETED from the overlay while this tab typed is written back WHOLE, never partial', async () => {
      const v1 = versionGraph()
      await boot(v1, 'V1')
      const mine = useModelStore.getState().addObject({ type: 'system', name: 'Mine', description: '', position: { x: 10, y: 20 }, size: { width: 200, height: 100 } } as any)
      await vi.waitFor(() => expect(read(v1.objectHead).objects[mine]?.name).toBe('Mine'), { timeout: 5_000 })
      { const { seedObjectForEdit } = await import('./bridge'); seedObjectForEdit(JSON.parse(JSON.stringify(read(v1.objectHead).objects[mine]))) }
      useModelStore.setState({ selectedItems: [{ type: 'object', id: mine }] } as any)
      await settleWrites()
      useModelStore.getState().updateObject(mine, { description: 'typed here' } as any)
      v1.objectHead.change((doc: any) => { delete doc.objects[mine] })
      await vi.waitFor(() => expect(read(v1.objectHead).objects[mine]?.description).toBe('typed here'), { timeout: 5_000 })
      await settleWrites()
      expect(read(v1.objectHead).objects[mine], 'the whole entity').toMatchObject({
        id: mine, type: 'system', name: 'Mine', description: 'typed here', position: { x: 10, y: 20 }, size: { width: 200, height: 100 },
      })
    })

    it('a colleague colour landing while this tab has an unwritten NAME edit of the same group survives the flush', async () => {
      const v1 = versionGraph()
      await boot(v1, 'V1')
      const g = useModelStore.getState().addGroup({ name: 'Zone', color: '#336699', objectIds: [] } as any)
      await vi.waitFor(() => expect(read(v1.meta).groups?.[g]?.name).toBe('Zone'), { timeout: 5_000 })
      await settleWrites()
      useModelStore.getState().updateGroup(g, { name: 'typed here' })
      v1.meta.change((doc: any) => { doc.groups[g].color = '#112233' })
      await vi.waitFor(() => expect(read(v1.meta).groups[g].name).toBe('typed here'), { timeout: 5_000 })
      await settleWrites()
      expect(read(v1.meta).groups[g].color, 'the colleague colour was written over').toBe('#112233')
      // Under boot-from-server the store takes ModelMeta's groups from the
      // next server render only (none here): a second write of this group
      // must not carry the colour the store still shows back either.
      useModelStore.getState().updateGroup(g, { name: 'typed again' })
      await vi.waitFor(() => expect(read(v1.meta).groups[g].name).toBe('typed again'), { timeout: 5_000 })
      await settleWrites()
      expect(read(v1.meta).groups[g].color, 'the colleague colour was written over by the second write').toBe('#112233')
    })

    // The four tests below cover what the tests above do not: a whole write
    // for groups and connections, the base not moved on a dirty arrival.
    it('groups: with the ModelMeta listener held (no projection reaches the store), no write carries the stale colour', async () => {
      const v1 = versionGraph()
      let gate = false
      const held: Array<() => void> = []
      const realOn = v1.meta.on.bind(v1.meta)
      vi.spyOn(v1.meta, 'on').mockImplementation(((event: string, fn: (...args: any[]) => void) =>
        realOn(event as any, (event === 'change'
          ? (...args: any[]) => { if (gate) held.push(() => fn(...args)); else fn(...args) }
          : fn) as any)) as any)
      await boot(v1, 'V1')
      const g = useModelStore.getState().addGroup({ name: 'Zone', color: '#336699', objectIds: [] } as any)
      await vi.waitFor(() => expect(read(v1.meta).groups?.[g]?.name).toBe('Zone'), { timeout: 5_000 })
      await settleWrites()
      gate = true
      useModelStore.getState().updateGroup(g, { name: 'typed here' })
      v1.meta.change((doc: any) => { doc.groups[g].color = '#112233' })
      await vi.waitFor(() => expect(read(v1.meta).groups[g].name).toBe('typed here'), { timeout: 5_000 })
      await settleWrites()
      expect(held.length, 'void-run guard: the listener was really held back').toBeGreaterThan(0)
      expect(useModelStore.getState().groups.find((x) => x.id === g)?.color, 'the store never got the colour').toBe('#336699')
      expect(read(v1.meta).groups[g].color, 'the colleague colour was written over').toBe('#112233')
      useModelStore.getState().updateGroup(g, { name: 'typed again' })
      await vi.waitFor(() => expect(read(v1.meta).groups[g].name).toBe('typed again'), { timeout: 5_000 })
      await settleWrites()
      expect(read(v1.meta).groups[g].color, 'second write').toBe('#112233')
      gate = false
      for (const run of held.splice(0)) run()
    })

    it('connections: a colleague write this tab has not received is not written back', async () => {
      const v1 = versionGraph()
      let gate = false
      const held: Array<() => void> = []
      const realOn = v1.connectionHead.on.bind(v1.connectionHead)
      vi.spyOn(v1.connectionHead, 'on').mockImplementation(((event: string, fn: (...args: any[]) => void) =>
        realOn(event as any, (event === 'change'
          ? (...args: any[]) => { if (gate) held.push(() => fn(...args)); else fn(...args) }
          : fn) as any)) as any)
      await boot(v1, 'V1')
      const from = useModelStore.getState().addObject({ type: 'system', name: 'A', description: '', position: { x: 0, y: 0 }, size: { width: 200, height: 100 } } as any)
      const to = useModelStore.getState().addObject({ type: 'system', name: 'B', description: '', position: { x: 300, y: 0 }, size: { width: 200, height: 100 } } as any)
      const link = useModelStore.getState().addConnection({ fromId: from, toId: to, label: 'drawn' } as any)
      await vi.waitFor(() => expect(read(v1.connectionHead).connections[link]?.label).toBe('drawn'), { timeout: 5_000 })
      await settleWrites()
      { const { seedConnectionForEdit } = await import('./bridge'); seedConnectionForEdit(JSON.parse(JSON.stringify(read(v1.connectionHead).connections[link]))) }
      useModelStore.setState({ selectedItems: [{ type: 'connection', id: link }] } as any)
      await settleWrites()
      gate = true
      useModelStore.getState().updateConnection(link, { label: 'typed here' } as any)
      v1.connectionHead.change((doc: any) => { doc.connections[link].description = 'described after the last arrival' })
      await vi.waitFor(() => expect(read(v1.connectionHead).connections[link].label).toBe('typed here'), { timeout: 5_000 })
      await settleWrites()
      expect(held.length, 'void-run guard').toBeGreaterThan(0)
      expect(read(v1.connectionHead).connections[link].description, 'a field this tab did not change was written').toBe('described after the last arrival')
      gate = false
      for (const run of held.splice(0)) run()
      await settleWrites()
      expect(useModelStore.getState().connections.find((c) => c.id === link)).toMatchObject({ label: 'typed here', description: 'described after the last arrival' })
    })

    it('a colleague renames TWICE while this tab types another field — the second rename is kept', async () => {
      const v1 = versionGraph()
      await boot(v1, 'V1')
      const mine = useModelStore.getState().addObject({ type: 'system', name: 'Mine', description: '', position: { x: 0, y: 0 }, size: { width: 200, height: 100 } } as any)
      await vi.waitFor(() => expect(read(v1.objectHead).objects[mine]?.name).toBe('Mine'), { timeout: 5_000 })
      { const { seedObjectForEdit } = await import('./bridge'); seedObjectForEdit(JSON.parse(JSON.stringify(read(v1.objectHead).objects[mine]))) }
      useModelStore.setState({ selectedItems: [{ type: 'object', id: mine }] } as any)
      await settleWrites()
      useModelStore.getState().updateObject(mine, { description: 'typed here' } as any)
      v1.objectHead.change((doc: any) => { doc.objects[mine].name = 'first rename' })
      await new Promise((resolve) => setTimeout(resolve, 0))
      v1.objectHead.change((doc: any) => { doc.objects[mine].name = 'second rename' })
      expect(useModelStore.getState().objects.find((o) => o.id === mine), 'store after the second arrival').toMatchObject({ name: 'second rename', description: 'typed here' })
      await vi.waitFor(() => expect(read(v1.objectHead).objects[mine].description).toBe('typed here'), { timeout: 5_000 })
      await settleWrites()
      expect(read(v1.objectHead).objects[mine].name).toBe('second rename')
    })

    it('a colleague changes a connection description TWICE while this tab types the label — the second is kept', async () => {
      const v1 = versionGraph()
      await boot(v1, 'V1')
      const from = useModelStore.getState().addObject({ type: 'system', name: 'A', description: '', position: { x: 0, y: 0 }, size: { width: 200, height: 100 } } as any)
      const to = useModelStore.getState().addObject({ type: 'system', name: 'B', description: '', position: { x: 300, y: 0 }, size: { width: 200, height: 100 } } as any)
      const link = useModelStore.getState().addConnection({ fromId: from, toId: to, label: 'drawn' } as any)
      await vi.waitFor(() => expect(read(v1.connectionHead).connections[link]?.label).toBe('drawn'), { timeout: 5_000 })
      await settleWrites()
      { const { seedConnectionForEdit } = await import('./bridge'); seedConnectionForEdit(JSON.parse(JSON.stringify(read(v1.connectionHead).connections[link]))) }
      useModelStore.setState({ selectedItems: [{ type: 'connection', id: link }] } as any)
      await settleWrites()
      useModelStore.getState().updateConnection(link, { label: 'typed here' } as any)
      v1.connectionHead.change((doc: any) => { doc.connections[link].description = 'first' })
      await new Promise((resolve) => setTimeout(resolve, 0))
      v1.connectionHead.change((doc: any) => { doc.connections[link].description = 'second' })
      await vi.waitFor(() => expect(read(v1.connectionHead).connections[link].label).toBe('typed here'), { timeout: 5_000 })
      await settleWrites()
      expect(read(v1.connectionHead).connections[link].description).toBe('second')
      expect(useModelStore.getState().connections.find((c) => c.id === link)).toMatchObject({ label: 'typed here', description: 'second' })
    })

    it('with the overlay listener NEVER delivering, a second edit after the first write does not put the stale name back', async () => {
      const v1 = versionGraph()
      let gate = false
      let dropped = 0
      const realOn = v1.objectHead.on.bind(v1.objectHead)
      vi.spyOn(v1.objectHead, 'on').mockImplementation(((event: string, fn: (...args: any[]) => void) =>
        realOn(event as any, (event === 'change'
          ? (...args: any[]) => { if (gate) dropped += 1; else fn(...args) }
          : fn) as any)) as any)
      await boot(v1, 'V1')
      const mine = useModelStore.getState().addObject({ type: 'system', name: 'Mine', description: '', position: { x: 0, y: 0 }, size: { width: 200, height: 100 } } as any)
      await vi.waitFor(() => expect(read(v1.objectHead).objects[mine]?.name).toBe('Mine'), { timeout: 5_000 })
      { const { seedObjectForEdit } = await import('./bridge'); seedObjectForEdit(JSON.parse(JSON.stringify(read(v1.objectHead).objects[mine]))) }
      useModelStore.setState({ selectedItems: [{ type: 'object', id: mine }] } as any)
      await settleWrites()
      gate = true
      useModelStore.getState().updateObject(mine, { description: 'first' } as any)
      v1.objectHead.change((doc: any) => { doc.objects[mine].name = 'renamed, never delivered' })
      await vi.waitFor(() => expect(read(v1.objectHead).objects[mine].description).toBe('first'), { timeout: 5_000 })
      await settleWrites()
      useModelStore.getState().updateObject(mine, { description: 'second' } as any)
      await vi.waitFor(() => expect(read(v1.objectHead).objects[mine].description).toBe('second'), { timeout: 5_000 })
      await settleWrites()
      expect(dropped, 'void-run guard: change events were dropped').toBeGreaterThan(0)
      expect(read(v1.objectHead).objects[mine].name).toBe('renamed, never delivered')
    })

    // The edit cycle's base — set at the cycle's start only,
    // for connections as for objects, and moved field by field at an arrival.
    async function ownObjectForEdit(v1: Graph): Promise<string> {
      const id = useModelStore.getState().addObject({ type: 'system', name: 'Mine', description: '', position: { x: 0, y: 0 }, size: { width: 200, height: 100 } } as any)
      await vi.waitFor(() => expect(read(v1.objectHead).objects[id]?.name).toBe('Mine'), { timeout: 5_000 })
      const { seedObjectForEdit } = await import('./bridge')
      seedObjectForEdit(JSON.parse(JSON.stringify(read(v1.objectHead).objects[id])))
      useModelStore.setState({ selectedItems: [{ type: 'object', id }] } as any)
      await settleWrites()
      return id
    }
    async function ownConnectionForEdit(v1: Graph): Promise<string> {
      const from = useModelStore.getState().addObject({ type: 'system', name: 'A', description: '', position: { x: 0, y: 0 }, size: { width: 200, height: 100 } } as any)
      const to = useModelStore.getState().addObject({ type: 'system', name: 'B', description: '', position: { x: 300, y: 0 }, size: { width: 200, height: 100 } } as any)
      const link = useModelStore.getState().addConnection({ fromId: from, toId: to, label: 'drawn' } as any)
      await vi.waitFor(() => expect(read(v1.connectionHead).connections[link]?.label).toBe('drawn'), { timeout: 5_000 })
      await settleWrites()
      const { seedConnectionForEdit } = await import('./bridge')
      seedConnectionForEdit(JSON.parse(JSON.stringify(read(v1.connectionHead).connections[link])))
      useModelStore.setState({ selectedItems: [{ type: 'connection', id: link }] } as any)
      await settleWrites()
      return link
    }

    it('with the connection overlay listener NEVER delivering, a second label edit after the first write does not put the stale description back', async () => {
      const v1 = versionGraph()
      let gate = false
      let dropped = 0
      const realOn = v1.connectionHead.on.bind(v1.connectionHead)
      vi.spyOn(v1.connectionHead, 'on').mockImplementation(((event: string, fn: (...args: any[]) => void) =>
        realOn(event as any, (event === 'change'
          ? (...args: any[]) => { if (gate) dropped += 1; else fn(...args) }
          : fn) as any)) as any)
      await boot(v1, 'V1')
      const link = await ownConnectionForEdit(v1)
      gate = true
      useModelStore.getState().updateConnection(link, { label: 'first' } as any)
      v1.connectionHead.change((doc: any) => { doc.connections[link].description = 'described, never delivered' })
      await vi.waitFor(() => expect(read(v1.connectionHead).connections[link].label).toBe('first'), { timeout: 5_000 })
      await settleWrites()
      useModelStore.getState().updateConnection(link, { label: 'second' } as any)
      await vi.waitFor(() => expect(read(v1.connectionHead).connections[link].label).toBe('second'), { timeout: 5_000 })
      await settleWrites()
      expect(dropped, 'void-run guard').toBeGreaterThan(0)
      expect(read(v1.connectionHead).connections[link].description).toBe('described, never delivered')
    })

    it('two different object fields typed in one cycle (no write between) are both written', async () => {
      const v1 = versionGraph()
      await boot(v1, 'V1')
      const id = await ownObjectForEdit(v1)
      useModelStore.getState().updateObject(id, { name: 'renamed here' } as any)
      useModelStore.getState().updateObject(id, { description: 'described here' } as any)
      await vi.waitFor(() => expect(read(v1.objectHead).objects[id].description).toBe('described here'), { timeout: 5_000 })
      await settleWrites()
      expect(read(v1.objectHead).objects[id]).toMatchObject({ name: 'renamed here', description: 'described here' })
    })

    it('two different connection fields typed in one cycle (no write between) are both written', async () => {
      const v1 = versionGraph()
      await boot(v1, 'V1')
      const link = await ownConnectionForEdit(v1)
      useModelStore.getState().updateConnection(link, { label: 'labelled here' } as any)
      useModelStore.getState().updateConnection(link, { description: 'described here' } as any)
      await vi.waitFor(() => expect(read(v1.connectionHead).connections[link].description).toBe('described here'), { timeout: 5_000 })
      await settleWrites()
      expect(read(v1.connectionHead).connections[link]).toMatchObject({ label: 'labelled here', description: 'described here' })
    })

    it('a colleague first writes the SAME object value, then another — this tab still wins its own field', async () => {
      const v1 = versionGraph()
      await boot(v1, 'V1')
      const id = await ownObjectForEdit(v1)
      useModelStore.getState().updateObject(id, { description: 'typed' } as any)
      v1.objectHead.change((doc: any) => { doc.objects[id].description = 'typed' })
      await new Promise((resolve) => setTimeout(resolve, 0))
      v1.objectHead.change((doc: any) => { doc.objects[id].description = 'other' })
      await new Promise((resolve) => setTimeout(resolve, 0))
      await settleWrites()
      await settleWrites()
      expect(read(v1.objectHead).objects[id].description).toBe('typed')
    })

    it('a colleague first writes the SAME connection label, then another — this tab still wins its own field', async () => {
      const v1 = versionGraph()
      await boot(v1, 'V1')
      const link = await ownConnectionForEdit(v1)
      useModelStore.getState().updateConnection(link, { label: 'typed' } as any)
      v1.connectionHead.change((doc: any) => { doc.connections[link].label = 'typed' })
      await new Promise((resolve) => setTimeout(resolve, 0))
      v1.connectionHead.change((doc: any) => { doc.connections[link].label = 'other' })
      await new Promise((resolve) => setTimeout(resolve, 0))
      await settleWrites()
      await settleWrites()
      expect(read(v1.connectionHead).connections[link].label).toBe('typed')
    })

    /** A server render of diagram `d1` carrying `groups` — the read model's view,
     * which may be older than ModelMeta — projected as a live refresh does. */
    async function projectRender(groups: unknown[]): Promise<void> {
      reads.fetchDiagramRender.mockClear()
      reads.fetchDiagramRender.mockResolvedValue({ projectionGeneration: 1, objects: [], connections: [], groups })
      if (useModelStore.getState().currentDiagramId !== 'd1') useModelStore.setState({ currentDiagramId: 'd1' } as any)
      await (window as any).__projectActive('d1')
      expect(reads.fetchDiagramRender, 'void-run guard: the render was fetched for d1').toHaveBeenCalledWith('d1')
    }

    it('a projection the stale guard drops does not make an untouched group read as changed here', async () => {
      const v1 = versionGraph()
      await boot(v1, 'V1')
      const g = useModelStore.getState().addGroup({ name: 'Payments', color: '#336699', objectIds: [] } as any)
      const h = useModelStore.getState().addGroup({ name: 'Other', color: '#336699', objectIds: [] } as any)
      await vi.waitFor(() => expect(read(v1.meta).groups?.[h]?.name).toBe('Other'), { timeout: 5_000 })
      await settleWrites()
      v1.meta.change((doc: any) => { doc.groups[g].name = 'Theirs' })
      // A projection for d1 resumes after the user moved to d2: it is dropped.
      useModelStore.setState({ currentDiagramId: 'd2' } as any)
      reads.fetchDiagramRender.mockClear()
      reads.fetchDiagramRender.mockResolvedValue({ projectionGeneration: 1, objects: [], connections: [], groups: [] })
      await (window as any).__projectActive('d1')
      expect(reads.fetchDiagramRender, 'void-run guard: the dropped projection did run').toHaveBeenCalledWith('d1')
      expect(useModelStore.getState().groups.find((x) => x.id === g)?.name, 'the store did not take it').toBe('Payments')
      useModelStore.getState().updateGroup(h, { color: '#222222' })
      await vi.waitFor(() => expect(read(v1.meta).groups[h].color).toBe('#222222'), { timeout: 5_000 })
      await settleWrites()
      expect(read(v1.meta).groups[g].name, 'the colleague rename of a group this tab did not touch').toBe('Theirs')
    })

    it('a group given a pasted icon (a NESTED undefined: no dark artwork) retires once written — a colleague rename shows and stays', async () => {
      const { captureGroupStyle, applyStyleToGroup } = await import('../../components/diagram/copyStyle')
      const { genericIconAssignment } = await import('../technologyUsage')
      const v1 = versionGraph()
      await boot(v1, 'V1')
      const source = useModelStore.getState().addGroup({ name: 'Source', color: '#112233', objectIds: [] } as any)
      useModelStore.getState().updateGroup(source, { icon: 'Kafka', iconAssignment: genericIconAssignment({ name: 'Kafka', iconLightPath: '/icons/kafka.svg' }) })
      const g = useModelStore.getState().addGroup({ name: 'Payments', color: '#336699', objectIds: [] } as any)
      // The real action: copy the source's style, paste it on g.
      const style = captureGroupStyle(useModelStore.getState().groups.find((x) => x.id === source)!)!
      const pasted = applyStyleToGroup(style, useModelStore.getState().groups.find((x) => x.id === g)!)!
      useModelStore.getState().updateGroup(g, pasted)
      const staged = useModelStore.getState().groups.find((x) => x.id === g)!
      expect('iconDarkPath' in staged.iconAssignment!, 'precondition: the paste left a nested undefined key').toBe(true)
      expect(staged.iconAssignment!.iconDarkPath).toBeUndefined()
      await vi.waitFor(() => expect(read(v1.meta).groups?.[g]?.icon).toBe('Kafka'), { timeout: 5_000 })
      useModelStore.setState({ currentDiagramId: 'd1' } as any)
      await settleWrites()
      let releaseOlder: (value: unknown) => void = () => undefined
      const empty = { projectionGeneration: 1, objects: [], connections: [], groups: [] }
      reads.fetchDiagramRender.mockReset()
      reads.fetchDiagramRender
        .mockImplementationOnce(() => new Promise((resolve) => { releaseOlder = resolve }))
        .mockResolvedValue(empty)
      const older = (window as any).__projectActive('d1')
      await (window as any).__projectActive('d1')
      v1.meta.change((doc: any) => { doc.groups[g].name = 'Theirs' })
      releaseOlder(empty)
      await older
      await (window as any).__projectActive('d1')
      expect(useModelStore.getState().groups.find((x) => x.id === g)?.name, 'the colleague rename reaches the screen').toBe('Theirs')
      useModelStore.getState().updateGroup(source, { color: '#222222' })
      await vi.waitFor(() => expect(read(v1.meta).groups[source].color).toBe('#222222'), { timeout: 5_000 })
      await settleWrites()
      expect(read(v1.meta).groups[g].name, 'the colleague rename of a group this tab did not touch since').toBe('Theirs')
    })

    it('a projection the OUT-OF-ORDER guard drops does not make an untouched group read as changed here', async () => {
      const v1 = versionGraph()
      await boot(v1, 'V1')
      const g = useModelStore.getState().addGroup({ name: 'Payments', color: '#336699', objectIds: [] } as any)
      const h = useModelStore.getState().addGroup({ name: 'Other', color: '#336699', objectIds: [] } as any)
      await vi.waitFor(() => expect(read(v1.meta).groups?.[h]?.name).toBe('Other'), { timeout: 5_000 })
      useModelStore.setState({ currentDiagramId: 'd1' } as any)
      await settleWrites()
      let releaseOlder: (value: unknown) => void = () => undefined
      const empty = { projectionGeneration: 1, objects: [], connections: [], groups: [] }
      reads.fetchDiagramRender.mockReset()
      reads.fetchDiagramRender
        .mockImplementationOnce(() => new Promise((resolve) => { releaseOlder = resolve }))
        .mockResolvedValue(empty)
      const older = (window as any).__projectActive('d1')
      await (window as any).__projectActive('d1')
      v1.meta.change((doc: any) => { doc.groups[g].name = 'Theirs' })
      releaseOlder(empty)
      await older
      expect(reads.fetchDiagramRender, 'void-run guard: both projections ran').toHaveBeenCalledTimes(2)
      expect(useModelStore.getState().groups.find((x) => x.id === g)?.name, 'the dropped projection did not reach the store').toBe('Payments')
      useModelStore.getState().updateGroup(h, { color: '#222222' })
      await vi.waitFor(() => expect(read(v1.meta).groups[h].color).toBe('#222222'), { timeout: 5_000 })
      await settleWrites()
      expect(read(v1.meta).groups[g].name, 'the colleague rename of a group this tab did not touch').toBe('Theirs')
    })

    it('a dropped projection does not make untouched rendered objects read as edited here', async () => {
      const v1 = versionGraph()
      await boot(v1, 'V1')
      const shape = (id: string, name: string) => ({ id, type: 'system', name, description: '', position: { x: 0, y: 0 }, size: { width: 200, height: 100 } })
      reads.fetchDiagramRender.mockReset()
      reads.fetchDiagramRender.mockImplementation(async () => ({ projectionGeneration: 1, objects: [shape('r1', 'Rendered one'), shape('r2', 'Rendered two')], connections: [], groups: [] }))
      useModelStore.setState({ currentDiagramId: 'd1' } as any)
      await (window as any).__projectActive('d1')
      await settleWrites()
      expect(useModelStore.getState().objects.map((o) => o.id)).toEqual(expect.arrayContaining(['r1', 'r2']))
      // Two overlapping projections of d1: the newer lands, the older resolves
      // last and is dropped by the out-of-order guard. Each render carries
      // fresh references.
      let releaseOlder: (value: unknown) => void = () => undefined
      const render = () => ({ projectionGeneration: 1, objects: [shape('r1', 'Rendered one'), shape('r2', 'Rendered two')], connections: [], groups: [] })
      reads.fetchDiagramRender.mockClear()
      reads.fetchDiagramRender.mockImplementationOnce(() => new Promise((resolve) => { releaseOlder = resolve }))
      const older = (window as any).__projectActive('d1')
      await (window as any).__projectActive('d1')
      const applied = useModelStore.getState().objects.find((o) => o.id === 'r1')
      releaseOlder(render())
      await older
      expect(reads.fetchDiagramRender, 'void-run guard: both projections ran').toHaveBeenCalledTimes(2)
      expect(useModelStore.getState().objects.find((o) => o.id === 'r1'), 'the dropped projection did not reach the store').toBe(applied)
      useModelStore.getState().updateObject('r2', { description: 'typed here' } as any)
      await vi.waitFor(() => expect(read(v1.objectHead).objects.r2?.description).toBe('typed here'), { timeout: 5_000 })
      await settleWrites()
      expect(read(v1.objectHead).objects.r1, 'an object this tab never touched is not written').toBeUndefined()
    })

    it('a dropped projection does not make untouched rendered connections read as edited here', async () => {
      const v1 = versionGraph()
      await boot(v1, 'V1')
      const shape = (id: string) => ({ id, type: 'system', name: id, description: '', position: { x: 0, y: 0 }, size: { width: 200, height: 100 } })
      const render = () => ({
        projectionGeneration: 1,
        objects: [shape('a'), shape('b')],
        connections: [{ id: 'c1', fromId: 'a', toId: 'b', label: 'one' }, { id: 'c2', fromId: 'b', toId: 'a', label: 'two' }],
        groups: [],
      })
      reads.fetchDiagramRender.mockReset()
      reads.fetchDiagramRender.mockImplementation(async () => render())
      useModelStore.setState({ currentDiagramId: 'd1' } as any)
      await (window as any).__projectActive('d1')
      await settleWrites()
      expect(useModelStore.getState().connections.map((c) => c.id)).toEqual(expect.arrayContaining(['c1', 'c2']))
      let releaseOlder: (value: unknown) => void = () => undefined
      reads.fetchDiagramRender.mockClear()
      reads.fetchDiagramRender.mockImplementationOnce(() => new Promise((resolve) => { releaseOlder = resolve }))
      const older = (window as any).__projectActive('d1')
      await (window as any).__projectActive('d1')
      const applied = useModelStore.getState().connections.find((c) => c.id === 'c1')
      releaseOlder(render())
      await older
      expect(reads.fetchDiagramRender, 'void-run guard: both projections ran').toHaveBeenCalledTimes(2)
      expect(useModelStore.getState().connections.find((c) => c.id === 'c1'), 'the dropped projection did not reach the store').toBe(applied)
      useModelStore.getState().updateConnection('c2', { label: 'typed here' } as any)
      await vi.waitFor(() => expect(read(v1.connectionHead).connections.c2?.label).toBe('typed here'), { timeout: 5_000 })
      await settleWrites()
      expect(read(v1.connectionHead).connections.c1, 'a connection this tab never touched is not written').toBeUndefined()
    })

    it('a colleague writing the SAME group field after this tab — the screen and ModelMeta show theirs, and this tab never writes its value back', async () => {
      const v1 = versionGraph()
      await boot(v1, 'V1')
      const g = useModelStore.getState().addGroup({ name: 'Payments', color: '#336699', objectIds: [] } as any)
      await vi.waitFor(() => expect(read(v1.meta).groups?.[g]?.name).toBe('Payments'), { timeout: 5_000 })
      await settleWrites()
      const seen = JSON.parse(JSON.stringify(read(v1.meta).groups[g]))
      useModelStore.getState().updateGroup(g, { name: 'Bill' })
      await vi.waitFor(() => expect(read(v1.meta).groups[g].name).toBe('Bill'), { timeout: 5_000 })
      await settleWrites()
      v1.meta.change((doc: any) => { doc.groups[g].name = 'Theirs' })
      // A render still older than both writes, then one that caught up.
      await projectRender([seen])
      expect(useModelStore.getState().groups.find((x) => x.id === g)?.name, 'screen after a lagging render').toBe('Theirs')
      await projectRender([JSON.parse(JSON.stringify(read(v1.meta).groups[g]))])
      expect(useModelStore.getState().groups.find((x) => x.id === g)?.name, 'screen after a caught-up render').toBe('Theirs')
      // This tab edits another field of the same group, then nothing for a while.
      useModelStore.getState().updateGroup(g, { color: '#222222' })
      await vi.waitFor(() => expect(read(v1.meta).groups[g].color).toBe('#222222'), { timeout: 5_000 })
      await settleWrites()
      await projectRender([JSON.parse(JSON.stringify(read(v1.meta).groups[g]))])
      await settleWrites()
      expect(read(v1.meta).groups[g].name, 'ModelMeta keeps the colleague name').toBe('Theirs')
      expect(useModelStore.getState().groups.find((x) => x.id === g)?.name, 'and so does the screen').toBe('Theirs')
    })

    it('a group change in the server render alone does not reach the store while ModelMeta has the group; it shows once ModelMeta has it', async () => {
      const v1 = versionGraph()
      await boot(v1, 'V1')
      const g = useModelStore.getState().addGroup({ name: 'Payments', color: '#336699', objectIds: [] } as any)
      await vi.waitFor(() => expect(read(v1.meta).groups?.[g]?.name).toBe('Payments'), { timeout: 5_000 })
      await settleWrites()
      // E.g. a REST write of the AI tools: the read model has projected it, this
      // tab's ModelMeta has not synced it yet. The store's groups come from
      // ModelMeta whenever it has them (bridge.ts, `patch.groups`).
      await projectRender([{ ...JSON.parse(JSON.stringify(read(v1.meta).groups[g])), name: 'Renamed by the AI tool' }])
      expect(useModelStore.getState().groups.find((x) => x.id === g)?.name).toBe('Payments')
      // The sync brings it into ModelMeta, then the next projection shows it.
      v1.meta.change((doc: any) => { doc.groups[g].name = 'Renamed by the AI tool' })
      await projectRender([JSON.parse(JSON.stringify(read(v1.meta).groups[g]))])
      expect(useModelStore.getState().groups.find((x) => x.id === g)?.name).toBe('Renamed by the AI tool')
      // And an edit of another group writes nothing back over it.
      const h = useModelStore.getState().addGroup({ name: 'Other', color: '#336699', objectIds: [] } as any)
      await vi.waitFor(() => expect(read(v1.meta).groups?.[h]?.name).toBe('Other'), { timeout: 5_000 })
      await settleWrites()
      expect(read(v1.meta).groups[g].name).toBe('Renamed by the AI tool')
    })

    it('a render older than ModelMeta, then an undo of the group back to its first name, is written', async () => {
      const v1 = versionGraph()
      await boot(v1, 'V1')
      const g = useModelStore.getState().addGroup({ name: 'Payments', color: '#336699', objectIds: [] } as any)
      await vi.waitFor(() => expect(read(v1.meta).groups?.[g]?.name).toBe('Payments'), { timeout: 5_000 })
      await settleWrites()
      const seen = JSON.parse(JSON.stringify(read(v1.meta).groups[g]))
      useModelStore.getState().updateGroup(g, { name: 'Bill' })
      await vi.waitFor(() => expect(read(v1.meta).groups[g].name).toBe('Bill'), { timeout: 5_000 })
      await settleWrites()
      useModelStore.getState().updateGroup(g, { name: 'Payments' })
      await projectRender([seen])
      await settleWrites()
      await settleWrites()
      expect(read(v1.meta).groups[g].name, 'the undo is written').toBe('Payments')
    })

    it('a render older than ModelMeta, then an undo of the group back to its first values, is written (reverse order)', async () => {
      const v1 = versionGraph()
      await boot(v1, 'V1')
      const g = useModelStore.getState().addGroup({ name: 'Payments', color: '#336699', objectIds: [] } as any)
      await vi.waitFor(() => expect(read(v1.meta).groups?.[g]?.name).toBe('Payments'), { timeout: 5_000 })
      await settleWrites()
      const seen = JSON.parse(JSON.stringify(read(v1.meta).groups[g]))
      useModelStore.getState().updateGroup(g, { name: 'Bill' })
      await vi.waitFor(() => expect(read(v1.meta).groups[g].name).toBe('Bill'), { timeout: 5_000 })
      await settleWrites()
      useModelStore.getState().updateGroup(g, { color: '#222222' })
      // The read model has not projected the rename yet.
      await projectRender([seen])
      // Ctrl+Z twice: back to the values the tab saw first.
      useModelStore.getState().updateGroup(g, { name: 'Payments', color: '#336699' })
      await settleWrites()
      await settleWrites()
      expect(read(v1.meta).groups[g], 'the undo is written').toMatchObject({ name: 'Payments', color: '#336699' })
    })

    it('a render older than ModelMeta does not make an untouched group\'s colleague value read as this tab\'s at the next write', async () => {
      const v1 = versionGraph()
      await boot(v1, 'V1')
      const g = useModelStore.getState().addGroup({ name: 'Payments', color: '#336699', objectIds: [] } as any)
      const h = useModelStore.getState().addGroup({ name: 'Other', color: '#336699', objectIds: [] } as any)
      await vi.waitFor(() => expect(read(v1.meta).groups?.[h]?.name).toBe('Other'), { timeout: 5_000 })
      await settleWrites()
      const seen = JSON.parse(JSON.stringify(read(v1.meta).groups[g]))
      v1.meta.change((doc: any) => { doc.groups[g].name = 'Theirs' })
      // The read model still shows the first name; the store takes ModelMeta's.
      await projectRender([seen, JSON.parse(JSON.stringify(read(v1.meta).groups[h]))])
      expect(useModelStore.getState().groups.find((x) => x.id === g)?.name).toBe('Theirs')
      // This tab edits ANOTHER group; a colleague renames g again before the flush.
      useModelStore.getState().updateGroup(h, { color: '#222222' })
      v1.meta.change((doc: any) => { doc.groups[g].name = 'Theirs again' })
      await vi.waitFor(() => expect(read(v1.meta).groups[h].color).toBe('#222222'), { timeout: 5_000 })
      await settleWrites()
      expect(read(v1.meta).groups[g].name, 'the colleague rename of a group this tab did not touch').toBe('Theirs again')
    })

    it('QA2-P3 after a colleague value arrives through the overlay, the next edit carries from THAT value', async () => {
      const v1 = versionGraph()
      await boot(v1, 'V1')
      v1.objectHead.change((doc: any) => {
        doc.objects['theirs-p3'] = { id: 'theirs-p3', type: 'system', name: 'New system', description: '', position: { x: 0, y: 0 }, size: { width: 200, height: 100 } }
      })
      await settleWrites()
      const { seedObjectForEdit } = await import('./bridge')
      seedObjectForEdit(JSON.parse(JSON.stringify(read(v1.objectHead).objects['theirs-p3'])))
      useModelStore.setState({ selectedItems: [{ type: 'object', id: 'theirs-p3' }] } as any)
      useModelStore.getState().updateObject('theirs-p3', { name: 'mine first' } as any)
      await vi.waitFor(() => expect(read(v1.objectHead).objects['theirs-p3'].name).toBe('mine first'), { timeout: 5_000 })
      await vi.waitFor(() => expect(intentOf('object', 'theirs-p3')?.sent?.workspace).toBe('default/V1'), { timeout: 5_000 })
      pendingEntityIntents.releaseSent(KEY, 'default/V1', () => true)
      expect(intentOf('object', 'theirs-p3'), 'void-run guard: released').toBeUndefined()
      v1.objectHead.change((doc: any) => { doc.objects['theirs-p3'].name = 'renamed by a colleague' })
      await settleWrites()
      expect(useModelStore.getState().objects.find((o) => o.id === 'theirs-p3')?.name, 'void-run guard: adopted').toBe('renamed by a colleague')
      useModelStore.getState().updateObject('theirs-p3', { name: 'mine second' } as any)
      await vi.waitFor(() => expect((intentOf('object', 'theirs-p3') as any)?.snapshot).toMatchObject({ name: 'mine second' }), { timeout: 5_000 })
      expect((intentOf('object', 'theirs-p3') as any).carryBaseline, 'the value the user saw before typing').toMatchObject({ name: 'renamed by a colleague' })
    })


    it('QA2-P4 a colleague write to a connection this tab drew is never written back from a stale store', async () => {
      const v1 = versionGraph()
      await boot(v1, 'V1')
      const from = useModelStore.getState().addObject({ type: 'system', name: 'A', description: '', position: { x: 0, y: 0 }, size: { width: 200, height: 100 } } as any)
      const to = useModelStore.getState().addObject({ type: 'system', name: 'B', description: '', position: { x: 300, y: 0 }, size: { width: 200, height: 100 } } as any)
      const link = useModelStore.getState().addConnection({ fromId: from, toId: to, label: 'drawn' } as any)
      await vi.waitFor(() => expect(read(v1.connectionHead).connections[link]?.label).toBe('drawn'), { timeout: 5_000 })
      await settleWrites()
      { const { seedConnectionForEdit } = await import('./bridge'); seedConnectionForEdit(JSON.parse(JSON.stringify(read(v1.connectionHead).connections[link]))) }
      useModelStore.setState({ selectedItems: [{ type: 'connection', id: link }] } as any)
      await settleWrites()
      useModelStore.getState().updateConnection(link, { label: 'touched here' } as any)
      await vi.waitFor(() => expect(read(v1.connectionHead).connections[link].label).toBe('touched here'), { timeout: 5_000 })
      await settleWrites()
      v1.connectionHead.change((doc: any) => { doc.connections[link].description = 'described by a colleague' })
      await settleWrites()
      useModelStore.getState().updateConnection(link, { label: 'touched again' } as any)
      await vi.waitFor(() => expect(read(v1.connectionHead).connections[link].label).toBe('touched again'), { timeout: 5_000 })
      await settleWrites()
      expect(read(v1.connectionHead).connections[link].description, 'the colleague’s description was written over').toBe('described by a colleague')
    })


    it('QA2-P5 a connection edit typed here and not yet written is not replaced by a colleague value', async () => {
      const v1 = versionGraph()
      await boot(v1, 'V1')
      const from = useModelStore.getState().addObject({ type: 'system', name: 'A', description: '', position: { x: 0, y: 0 }, size: { width: 200, height: 100 } } as any)
      const to = useModelStore.getState().addObject({ type: 'system', name: 'B', description: '', position: { x: 300, y: 0 }, size: { width: 200, height: 100 } } as any)
      const link = useModelStore.getState().addConnection({ fromId: from, toId: to, label: 'drawn' } as any)
      await vi.waitFor(() => expect(read(v1.connectionHead).connections[link]?.label).toBe('drawn'), { timeout: 5_000 })
      await settleWrites()
      { const { seedConnectionForEdit } = await import('./bridge'); seedConnectionForEdit(JSON.parse(JSON.stringify(read(v1.connectionHead).connections[link]))) }
      useModelStore.setState({ selectedItems: [{ type: 'connection', id: link }] } as any)
      await settleWrites()
      useModelStore.getState().updateConnection(link, { label: 'typed here' } as any)
      v1.connectionHead.change((doc: any) => { doc.connections[link].description = 'described by a colleague' })
      expect(useModelStore.getState().connections.find((c) => c.id === link)?.label, 'the store lost what was just typed').toBe('typed here')
      await vi.waitFor(() => expect(read(v1.connectionHead).connections[link].label).toBe('typed here'), { timeout: 5_000 })
    })


    it('the carry baseline of a second edit is what this tab wrote first once released, not the value it hydrated', async () => {
      const v1 = versionGraph()
      await boot(v1, 'V1')
      v1.objectHead.change((doc: any) => { // created by another tab
        doc.objects.theirs = { id: 'theirs', type: 'system', name: 'New system', description: '', position: { x: 0, y: 0 }, size: { width: 200, height: 100 } }
      })
      await settleWrites()
      const { seedObjectForEdit } = await import('./bridge')
      seedObjectForEdit(JSON.parse(JSON.stringify(read(v1.objectHead).objects.theirs)))
      useModelStore.getState().updateObject('theirs', { name: 'renamed after the copy' } as any)
      await vi.waitFor(() => expect(read(v1.objectHead).objects.theirs.name).toBe('renamed after the copy'), { timeout: 5_000 })
      await vi.waitFor(() => expect(intentOf('object', 'theirs')?.sent?.workspace).toBe('default/V1'), { timeout: 5_000 })
      pendingEntityIntents.releaseSent(KEY, 'default/V1', () => true)
      expect(intentOf('object', 'theirs'), 'void-run guard: released').toBeUndefined()
      useModelStore.getState().updateObject('theirs', { name: 'written in the outage' } as any)
      await vi.waitFor(() => expect((intentOf('object', 'theirs') as any)?.snapshot).toMatchObject({ name: 'written in the outage' }), { timeout: 5_000 })
      const record = intentOf('object', 'theirs') as any
      expect(record.carryBaseline, 'the value this tab wrote and saw, not the one it hydrated').toMatchObject({ name: 'renamed after the copy' })
      // The merge baseline keeps its own rule (crash replay, flows).
      expect(record.baseline).toMatchObject({ name: 'New system' })
    })

    it('a second edit typed during the wait, after a rename V2 never got, is offered — not written over V2 (measured in the browser)', async () => {
      const v1 = versionGraph()
      const v2 = versionGraph()
      await boot(v1, 'V1')
      const id = useModelStore.getState().addObject({
        type: 'system', name: 'New system', description: '', position: { x: 0, y: 0 }, size: { width: 200, height: 100 },
      } as any)
      await vi.waitFor(() => expect(intentOf('object', id)?.sent?.workspace).toBe('default/V1'), { timeout: 5_000 })
      pendingEntityIntents.releaseSent(KEY, 'default/V1', () => true)
      // The fork copies it before this tab renames it.
      const copied = JSON.parse(JSON.stringify(read(v1.objectHead).objects[id]))
      v2.objectHead.change((doc: any) => { doc.objects[id] = copied })
      const { seedObjectForEdit } = await import('./bridge')
      seedObjectForEdit(copied)
      useModelStore.getState().updateObject(id, { name: 'renamed after the copy' } as any)
      await vi.waitFor(() => expect(intentOf('object', id)?.sent?.workspace).toBe('default/V1'), { timeout: 5_000 })
      pendingEntityIntents.releaseSent(KEY, 'default/V1', () => true)
      let answer: (versionId: string) => void = () => undefined
      vi.spyOn(repoModule, 'askCurrentVersion').mockImplementation(() => new Promise((resolve) => { answer = resolve }))
      vi.spyOn(repoModule, 'getRootHandle').mockImplementation(async () => {
        rememberResolvedWorkspace(REF, { landscapeId: 'default', versionId: 'V2' }, { from: 'root-fetch', rootUrl: v2.root.url })
        return v2.root as any
      })
      vi.spyOn(repoModule, 'findModelMetaHandle').mockResolvedValue(v2.meta as any)
      vi.spyOn(repoModule, 'getRegistryShardHandles').mockResolvedValue([v2.shard] as any)
      noteWorkspaceBinding({ landscapeId: 'default', versionId: 'V2' }, {})
      useModelStore.getState().updateObject(id, { name: 'written in the outage' } as any)
      await vi.waitFor(() => expect(read(v1.objectHead).objects[id].name).toBe('written in the outage'), { timeout: 5_000 })
      answer('V2')
      await offeredBack(id, 'name', 'written in the outage', 'New system')
      expect(read(v2.objectHead).objects[id].name, 'written over the new version without review').toBe('New system')
    }, 25_000)

    it('an edit typed here and not yet written is not replaced by a colleague’s value arriving meanwhile', async () => {
      const v1 = versionGraph()
      await boot(v1, 'V1')
      const mine = useModelStore.getState().addObject({ type: 'system', name: 'Mine', description: '', position: { x: 0, y: 0 }, size: { width: 200, height: 100 } } as any)
      await vi.waitFor(() => expect(read(v1.objectHead).objects[mine]?.name).toBe('Mine'), { timeout: 5_000 })
      const { seedObjectForEdit } = await import('./bridge')
      seedObjectForEdit(JSON.parse(JSON.stringify(read(v1.objectHead).objects[mine])))
      useModelStore.setState({ selectedItems: [{ type: 'object', id: mine }] } as any)
      await settleWrites()
      // Typed here, still in the write debounce, when another tab's value lands.
      useModelStore.getState().updateObject(mine, { description: 'typed here' } as any)
      v1.objectHead.change((doc: any) => { doc.objects[mine].name = 'renamed by a colleague' })
      expect(useModelStore.getState().objects.find((o) => o.id === mine)?.description, 'the store lost what was just typed').toBe('typed here')
      await vi.waitFor(() => expect(read(v1.objectHead).objects[mine].description).toBe('typed here'), { timeout: 5_000 })
    })

    // No change of version anywhere here: ordinary editing by two tabs.
    it('outside any change of version, a colleague’s write to an object this tab created is never written back from a stale store', async () => {
      const v1 = versionGraph()
      await boot(v1, 'V1')
      const mine = useModelStore.getState().addObject({ type: 'system', name: 'Mine', description: '', position: { x: 0, y: 0 }, size: { width: 200, height: 100 } } as any)
      const other = useModelStore.getState().addObject({ type: 'system', name: 'New system', description: '', position: { x: 300, y: 0 }, size: { width: 200, height: 100 } } as any)
      await vi.waitFor(() => expect(read(v1.objectHead).objects[other]?.name).toBe('New system'), { timeout: 5_000 })
      await settleWrites()
      // Both were opened in the side panel, as the tab did on the Model Objects page; only `mine` stays selected.
      const { seedObjectForEdit } = await import('./bridge')
      for (const id of [other, mine]) seedObjectForEdit(JSON.parse(JSON.stringify(read(v1.objectHead).objects[id])))
      useModelStore.setState({ selectedItems: [{ type: 'object', id: mine }] } as any)
      // This tab wrote it (the store then holds the written value, not the hydrated one).
      useModelStore.getState().updateObject(other, { description: 'touched here' } as any)
      await vi.waitFor(() => expect(read(v1.objectHead).objects[other].description).toBe('touched here'), { timeout: 5_000 })
      await settleWrites()
      const recordedBefore = intentOf('object', other)?.revision
      // Another tab renames it.
      v1.objectHead.change((doc: any) => { doc.objects[other].name = 'renamed by a colleague' })
      await settleWrites()
      useModelStore.getState().updateObject(mine, { name: 'Mine, edited' } as any)
      await vi.waitFor(() => expect(read(v1.objectHead).objects[mine].name).toBe('Mine, edited'), { timeout: 5_000 })
      await settleWrites()
      expect(read(v1.objectHead).objects[other].name, 'the colleague’s rename was written over').toBe('renamed by a colleague')
      expect(intentOf('object', other)?.revision, 're-recorded as if typed here').toBe(recordedBefore)
    })
  })
})

// Correctness review I-c, F13–F15: what the old version is asked about each
// edit, and what a failure of that second round must not undo.
/** For what is not an object nor a connection: a ledger offers or writes what
 * the old version could not confirm, whichever flush it lacks. */
describe('asking the old version which edits it lacks', () => {
  const W = 'probe/missing'
  const V1 = { landscapeId: 'default', versionId: 'V1' }
  const sent = (id: string, documentId: string, heads: string[]) => {
    const before = { id, name: 'seen' }
    const revision = pendingEntityIntents.recordUpsert(W, 'group', id, { ...before, name: 'typed' } as any, before as any)
    pendingEntityIntents.noteTyped(W, 'group', id, before)
    pendingEntityIntents.markSent(W, 'group', [id], revision, { workspace: 'default/V1', carriers: [{ documentId, heads }] })
  }
  afterEach(() => {
    pendingEntityIntents.releaseSent(W, 'default/V1', () => true)
    vi.restoreAllMocks()
  })

  it('keeps what the first round proved when the second one fails (F14)', async () => {
    const { __durableInWorkspaceForTest } = await import('./bridge')
    sent('o1', 'docA', ['a1'])
    sent('o2', 'docB', ['b1'])
    const ask = vi.spyOn(durableSync, 'acknowledgeDurableDocumentHeads')
      .mockImplementationOnce(async (documents) => documents.map(({ documentId }) => ({ documentId, durable: documentId === 'docA' })))
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
    const { durable, missing } = await __durableInWorkspaceForTest(W, 'default/V1', V1)
    expect(ask).toHaveBeenCalledTimes(2)
    expect([...durable]).toEqual(['docA'])
    expect(missing.size).toBe(0)
  })

  it('asks a bounded number of rounds, one carrier per document each (F15)', async () => {
    const { __durableInWorkspaceForTest } = await import('./bridge')
    for (let i = 0; i < 12; i += 1) sent(`o${i}`, 'docB', [`b${i}`])
    const ask = vi.spyOn(durableSync, 'acknowledgeDurableDocumentHeads')
      .mockImplementation(async (documents) => documents.map(({ documentId }) => ({ documentId, durable: false, missing: true })))
    const { missing } = await __durableInWorkspaceForTest(W, 'default/V1', V1)
    for (const call of ask.mock.calls.slice(1)) expect(call[0]).toHaveLength(1)
    expect(ask.mock.calls.length).toBe(1 + 8)
    expect(missing.size).toBe(8)
  })

  it('asks about the flush that SENT a field even when the record was typed into again (F13)', async () => {
    const { __durableInWorkspaceForTest } = await import('./bridge')
    const before = { id: 'o1', name: 'seen' }
    const r1 = pendingEntityIntents.recordUpsert(W, 'group', 'o1', { ...before, name: 'mine' } as any, before as any)
    pendingEntityIntents.noteTyped(W, 'group', 'o1', before)
    const r2 = pendingEntityIntents.recordUpsert(W, 'group', 'o1', { ...before, name: 'mine', description: 'more' } as any, before as any)
    pendingEntityIntents.noteTyped(W, 'group', 'o1', { ...before, name: 'mine' })
    pendingEntityIntents.markSent(W, 'group', ['o1'], r1, { workspace: 'default/V1', carriers: [{ documentId: 'docB', heads: ['h1'] }] })
    pendingEntityIntents.markSent(W, 'group', ['o1'], r2, { workspace: 'default/V1', carriers: [{ documentId: 'docB', heads: ['h2'] }] })
    const ask = vi.spyOn(durableSync, 'acknowledgeDurableDocumentHeads')
      .mockImplementation(async (documents) => documents.map(({ documentId }) => ({ documentId, durable: false, missing: true })))
    const { missing } = await __durableInWorkspaceForTest(W, 'default/V1', V1)
    expect(ask.mock.calls.flatMap((call) => call[0].map(({ heads }) => heads.join(',')))).toContain('h1')
    expect(missing.has('docB|h1')).toBe(true)
  })
})

// Correctness lens N1: in the boot window the capture is not
// subscribed yet, so an edit typed then is in the store only, never dirty. A
// colleague's overlay value must not replace it there.
describe('a colleague’s overlay value during the boot window (correctness N1)', () => {
  it('leaves what the user typed in the store; outside the window it is adopted (control)', async () => {
    const { __adoptRemoteOverlayValuesForTest } = await import('./bridge')
    const typed = { id: 'n1-object', type: 'system', name: 'typed during the boot', description: '' } as any
    const theirs = { ...typed, name: 'a colleague’s' }
    const before = useModelStore.getState().objects
    try {
      useModelStore.setState({ objects: [...before, typed] } as any)
      __adoptRemoteOverlayValuesForTest('object', new Map([[typed.id, theirs]]), true)
      expect(useModelStore.getState().objects.find((o) => o.id === typed.id)?.name, 'erased during the boot window').toBe('typed during the boot')
      __adoptRemoteOverlayValuesForTest('object', new Map([[typed.id, theirs]]), false)
      expect(useModelStore.getState().objects.find((o) => o.id === typed.id)?.name, 'void-run guard: adopted outside the window').toBe('a colleague’s')
    } finally {
      useModelStore.setState({ objects: before } as any)
    }
  })
})
