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

import { getHeads } from '@automerge/automerge'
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
  pendingEntityIntents.serialize(KEY).find((intent) => intent.kind === kind && intent.id === id)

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
        await vi.waitFor(() => expect(intentOf('object', id)?.sent?.workspace, 'not settled in V2').toBe('default/V2'), { timeout: 12_000 })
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
    const before = writes.length
    noteWorkspaceBinding({ landscapeId: 'default', versionId: 'V2' }, {})
    expect(writes.slice(before).some((value) => Array.isArray(value)
      && value.some((intent: any) => intent.id === id && intent.typedOffline?.includes('name'))), 'persisted at the frame').toBe(true)
    answer('V2')
    await vi.waitFor(() => expect(intentOf('object', id)?.sent?.workspace, 'not settled in V2').toBe('default/V2'), { timeout: 15_000 })
    expect(read(v1.objectHead).objects[id].name, 'void-run guard: the stop wrote it into V1 locally').toBe('Payment API')
    await offeredBack(id, 'name', 'Payment API', 'Older name')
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
    const id = useModelStore.getState().addObject({
      type: 'system', name: 'Made offline', position: { x: 0, y: 0 }, size: { width: 200, height: 100 },
    } as any)
    await vi.waitFor(() => expect(intentOf('object', id)?.typedOffline, 'void-run guard').toBeDefined())
    noteWorkspaceBinding({ landscapeId: 'default', versionId: 'V1' }, {})
    expect(intentOf('object', id)).toBeDefined()
    expect(intentOf('object', id)?.typedOffline).toBeUndefined()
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
      await vi.waitFor(() => expect(pendingEntityIntents.serialize(NAMED_KEY).find((intent) => intent.id === diagramId), 'released in V1').toBeUndefined(), { timeout: 8_000 })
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
      // by the answer. One object: no later write of the journal follows.
      let current = 'V1'
      server(() => current, () => false)
      const v1 = versionGraph()
      await boot(v1, 'V1')
      const id = useModelStore.getState().addObject({
        type: 'system', name: 'Sent before the tab knew, never confirmed', position: { x: 0, y: 0 }, size: { width: 200, height: 100 },
      } as any)
      await vi.waitFor(() => expect(intentOf('object', id)?.sent?.workspace, 'void-run guard: SENT in V1').toBe('default/V1'), { timeout: 5_000 })
      expect(intentOf('object', id)?.keptByHold, 'void-run guard: not stamped by markSent').toBeUndefined()
      current = 'V2'
      await vi.waitFor(() => expect(intentOf('object', id), 'void-run guard: stamped by the answer').toMatchObject({ keptByHold: true }), { timeout: 8_000 })
      // On the disk at once: a crash, unlike the stop below, writes nothing.
      const onDisk = async () => ((await durabilityKvStore().get<SerializedEntityIntent[]>(`pending-entity-intents:v4:tab:${entityIntentTabId}`)) ?? [])
        .find((record) => record.id === id)
      await vi.waitFor(async () => expect(await onDisk(), 'stamped on the disk before any stop').toMatchObject({ keptByHold: true }), { timeout: 3_000 })
      await stop()
      pendingEntityIntents.__forgetInMemoryForTest(KEY)
      // V1 has it after all, by the time the tab comes back on V2.
      server('V2')
      const v2 = versionGraph()
      await boot(v2, 'V2')
      await vi.waitFor(() => expect(read(v2.objectHead).objects[id]?.name, 'carried into V2').toBe('Sent before the tab knew, never confirmed'), { timeout: 10_000 })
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
      const mine = (id: string) => pendingEntityIntents.serialize(NAMED_KEY).find((intent) => intent.id === id)
      await vi.waitFor(() => expect(mine(b), 'B released in V1').toBeUndefined(), { timeout: 10_000 })
      expect(mine(a), 'A forgotten').toBeUndefined()
      expect(holdLeft(NAMED_KEY)).toEqual([])
    }, 40_000)
  })

  describe('the capture baseline (stale baseline, measured in the browser)', () => {
    // a later change (pre-existing, measured by the default-version carry work QA lens 2 on develop as on the default-version carry work:
    // 7 of 7 in the browser): a dirty id adopts no remote value, and the next
    // write re-expresses the whole object from the store. Red until a later change fixes it.
    it.skip('a later change: a colleague rename landing while this tab has an unwritten edit of ANOTHER field survives the flush (QA2-P1)', async () => {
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
      await vi.waitFor(() => expect(intentOf('object', id)?.sent?.workspace, 'not settled in V2').toBe('default/V2'), { timeout: 12_000 })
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
describe('asking the old version which edits it lacks', () => {
  const W = 'probe/missing'
  const V1 = { landscapeId: 'default', versionId: 'V1' }
  const sent = (id: string, documentId: string, heads: string[]) => {
    const before = { id, type: 'system', name: 'seen' }
    const revision = pendingEntityIntents.recordUpsert(W, 'object', id, { ...before, name: 'typed' } as any, before as any)
    pendingEntityIntents.noteTyped(W, 'object', id, before)
    pendingEntityIntents.markSent(W, 'object', [id], revision, { workspace: 'default/V1', carriers: [{ documentId, heads }] })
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
    const before = { id: 'o1', type: 'system', name: 'seen' }
    const r1 = pendingEntityIntents.recordUpsert(W, 'object', 'o1', { ...before, name: 'mine' } as any, before as any)
    pendingEntityIntents.noteTyped(W, 'object', 'o1', before)
    const r2 = pendingEntityIntents.recordUpsert(W, 'object', 'o1', { ...before, name: 'mine', description: 'more' } as any, before as any)
    pendingEntityIntents.noteTyped(W, 'object', 'o1', { ...before, name: 'mine' })
    pendingEntityIntents.markSent(W, 'object', ['o1'], r1, { workspace: 'default/V1', carriers: [{ documentId: 'docB', heads: ['h1'] }] })
    pendingEntityIntents.markSent(W, 'object', ['o1'], r2, { workspace: 'default/V1', carriers: [{ documentId: 'docB', heads: ['h2'] }] })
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
