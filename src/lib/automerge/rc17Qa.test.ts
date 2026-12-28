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
 * Scenarios of seeded and replayed edits (22/12/2026),
 * over the fixture of bridgeSeedStaleServer.test.ts. Green on develop
 * e279bdd9c, and red on intermediate states of this change (the pending edit across new heads, and the
 * two « read » cases lost to an abandoned V1 rule). They hold a later V1
 * to develop's behaviour where it cannot tell whose value it reads.
 */

// @vitest-environment jsdom

/* eslint-disable @typescript-eslint/no-explicit-any */

import { afterEach, beforeEach, describe, expect, vi } from 'vitest'
import { itInParts } from '../../testing/splitSuite.testkit'
import * as repoModule from './repo'
import { repo } from './repo'
import { pendingEntityIntents } from './entityIntents'
import { OVERLAY_WRITE_HEAD_VERSION } from './overlayWriteHead'
import type { ModelMeta, RegistryShard, RootDoc } from './types'
import { setActiveWorkspaceRef, workspaceRefKey, type WorkspaceRef } from './workspace'
import {
  __resetResolvedWorkspacesForTest,
  __resetWorkspaceBindingFramesForTest,
  holdWorkspaceOn,
  rememberResolvedWorkspace,
} from './workspaceBinding'
import { createMemoryKvStore, __setWorkspaceKvBaseForTest } from '../modelQuery/kvStore'
import { __setServerFetchForTest } from '../modelQuery/server'
import { useModelStore } from '../../stores/modelStore'
import { useAutomergeStatus } from '../../stores/automergeStatusStore'

// Too slow for one file: its tests run in 4, this one and its `.part` siblings
// (src/testing/splitSuite.testkit.ts).
const it = itInParts(4, import.meta.url)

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

async function boot(graph: Graph) {
  vi.spyOn(repoModule, 'getRootHandle').mockImplementation(async () => {
    rememberResolvedWorkspace(REF, { landscapeId: 'default', versionId: 'V1' }, { from: 'root-fetch', rootUrl: graph.root.url })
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

/** A page reload: a fresh bridge, nothing in memory, the documents kept. */
async function reload(graph: Graph): Promise<void> {
  const { stopBridge } = await import('./bridge')
  stopBridge()
  await settleWrites()
  resetStores()
  pendingEntityIntents.__forgetInMemoryForTest(KEY)
  await boot(graph)
  await settleWrites()
}

/** The read model, behind: it answers `copies[path]`, 404 otherwise. */
const serverAnswers = new Map<string, unknown>()
/** Every path the page asked the server, in order (cleared per test). */
const serverRequests: string[] = []
function readModelBehind(): void {
  __setServerFetchForTest(async (url: string) => {
    const path = new URL(url, 'http://test.invalid').pathname
    serverRequests.push(path)
    const body = serverAnswers.get(path)
    if (body === undefined) return new Response('{}', { status: 404 })
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
  })
}

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value))

describe('a seeded edit keeps written fields, further scenarios', () => {
  beforeEach(async () => {
    const { __resetBootCachedRootFallbackForTest } = await import('./bridge')
    __resetBootCachedRootFallbackForTest()
    localStorage.clear()
    localStorage.setItem('maplespire:bootFromServer', 'true')
    localStorage.setItem('maplespire:serverReadModel', 'true')
    __setWorkspaceKvBaseForTest(createMemoryKvStore())
    pendingEntityIntents.__forgetInMemoryForTest(KEY)
    setActiveWorkspaceRef(REF)
    reads.fetchDiagramRender.mockRejectedValue(new TypeError('Failed to fetch'))
    reads.fetchDiagramListPage.mockResolvedValue({ items: [], nextCursor: null, total: 0 })
    reads.fetchDiagramMeta.mockResolvedValue(undefined)
    serverAnswers.clear()
    serverRequests.length = 0
    readModelBehind()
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
    __setServerFetchForTest(null)
    repoModule.activeDocumentShare.beginSession('b1: next test')
    repoModule.activeDocumentShare.endSession()
    holdWorkspaceOn(null)
    __resetWorkspaceBindingFramesForTest()
    __resetResolvedWorkspacesForTest()
    __setWorkspaceKvBaseForTest(null)
    localStorage.clear()
    vi.restoreAllMocks()
  })

  type Kind = 'connection' | 'object'
  function adapter(kind: Kind) {
    const isC = kind === 'connection'
    const typedField = isC ? 'label' : 'name'
    return {
      typedField,
      /** A field the next edit types, held by neither the server nor the colleague. */
      nextField: isC ? 'technology' : 'shortDescription',
      doc: (g: Graph, id: string) => (isC ? read(g.connectionHead).connections : read(g.objectHead).objects)[id],
      entity: (id: string, over: Record<string, unknown> = {}): any => (isC
        ? { id, fromId: 'o-x', toId: 'o-y', label: 'drawn', description: 'old description', ...over }
        : { id, type: 'system', name: 'drawn', description: 'old description', position: { x: 0, y: 0 }, size: { width: 200, height: 100 }, ...over }),
      path: (id: string) => `/api/model/${kind}/${id}`,
      wrap: (value: unknown) => (isC ? { connection: value } : { object: value }),
      putInOverlay: (g: Graph, id: string, value: unknown) => (isC
        ? g.connectionHead.change((doc: any) => { doc.connections[id] = clone(value) })
        : g.objectHead.change((doc: any) => { doc.objects[id] = clone(value) })),
      lookup: async (id: string): Promise<any> => {
        const { getModelQuery } = await import('../modelQuery')
        return isC ? getModelQuery().connection(id) : getModelQuery().object(id)
      },
      seed: async (value: any) => {
        const bridge = await import('./bridge')
        if (isC) bridge.seedConnectionForEdit(value)
        else bridge.seedObjectForEdit(value)
      },
      shown: (id: string): any => (isC ? useModelStore.getState().connections : useModelStore.getState().objects).find((e: any) => e.id === id),
      select: (id: string) => useModelStore.setState({ selectedItems: [{ type: kind, id }] } as any),
      update: (id: string, patch: Record<string, unknown>) => (isC
        ? useModelStore.getState().updateConnection(id, patch as any)
        : useModelStore.getState().updateObject(id, patch as any)),
      drop: (id: string) => useModelStore.setState((isC
        ? { selectedItems: [], connections: useModelStore.getState().connections.filter((c) => c.id !== id) }
        : { selectedItems: [], objects: useModelStore.getState().objects.filter((o) => o.id !== id) }) as any),
      dirty: () => (window as any).__bridgeDebug?.()[isC ? 'dirtyConn' : 'dirtyObj'],
      journaled: (id: string): any => pendingEntityIntents.folded(KEY).find((r) => r.kind === kind && r.id === id),
    }
  }

  /** The records of `id`, as the journal has them on the disk. */
  const onDisk = (id: string): unknown[] => structuredClone(pendingEntityIntents.serialize(KEY).filter((r) => r.id === id))

  /** Booted on `v1`, writes paused, the replay pending and not written. */
  async function bootReplayPaused(kind: Kind, v1: Graph, id: string) {
    const a = adapter(kind)
    const bridge = await import('./bridge')
    await boot(v1)
    bridge.__pauseWritesAsByHopForTest(true)
    await vi.waitFor(() => expect(a.dirty(), 'void-run guard: replayed, pending').toBe(1), { timeout: 5_000 })
    await settleWrites()
    expect(a.doc(v1, id), 'void-run guard: the overlay never held it').toBeUndefined()
    return bridge
  }

  /** An edit of ANOTHER entity of the same kind: runs a write pass. */
  async function editAnotherOf(kind: Kind, v1: Graph, otherId: string): Promise<void> {
    const a = adapter(kind)
    serverAnswers.set(a.path(otherId), a.wrap(a.entity(otherId, { [a.typedField]: 'other' })))
    await a.seed(await a.lookup(otherId))
    a.select(otherId)
    a.update(otherId, { [a.typedField]: 'other edited' })
    await vi.waitFor(() => expect(a.doc(v1, otherId)?.[a.typedField], 'void-run guard: the other edit written').toBe('other edited'), { timeout: 8_000 })
    await settleWrites()
  }

  function witnessAnswers(kind: Kind, id: string, value: unknown): void {
    serverAnswers.set('/api/model/durability-witness', {
      landscapeId: 'default', versionId: 'V1', absenceProvable: true,
      objects: kind === 'object' ? { [id]: clone(value) } : {},
      connections: kind === 'connection' ? { [id]: clone(value) } : {},
      batches: {},
    })
  }

  // ---- Added against 7b2114ac7 ----
  const removeOf = (kind: Kind, g: Graph, id: string) => (kind === 'connection'
    ? g.connectionHead.change((doc: any) => { delete doc.connections[id] })
    : g.objectHead.change((doc: any) => { delete doc.objects[id] }))
  const rowsKv = async () => (await import('../modelQuery/kvStore')).workspaceKvStore()

  describe.each(['connection', 'object'] as const)('a %s', (kind) => {
    const a = adapter(kind)
    const tag = kind === 'connection' ? 'k' : 'o'
    const f = a.typedField
    const g = a.nextField
    const reseed = async (id: string, copy: Record<string, unknown>) => {
      a.drop(id)
      await settleWrites()
      serverAnswers.set(a.path(id), a.wrap(clone(copy)))
      await a.seed(await a.lookup(id))
    }
    const type = async (v: Graph, id: string, patch: Record<string, unknown>) => {
      a.select(id)
      a.update(id, patch)
      const [k, x] = Object.entries(patch)[0]
      await vi.waitFor(() => expect(a.doc(v, id)?.[k], 'void-run guard: written').toEqual(x), { timeout: 5_000 })
      await settleWrites()
    }
    /** `onAttached` runs in the tick that attached the head, before the store shows it. */
    const nextHead = async (v: Graph, entries: Record<string, unknown>, onAttached?: () => void) => {
      const isC = kind === 'connection'
      const next = repo.create<Record<string, unknown>>({ [isC ? 'connections' : 'objects']: clone(entries), writeHeadVersion: 1 })
      const before = next.listenerCount('change')
      if (onAttached) {
        const on = next.on.bind(next)
        ;(next as any).on = (event: any, listener: any) => {
          if (event === 'change') { delete (next as any).on; queueMicrotask(onAttached) }
          return on(event, listener)
        }
      }
      v.meta.change((doc: any) => {
        doc[isC ? 'editsConnectionShardUrl' : 'editsObjectShardUrl'] = next.url
        doc[isC ? 'editsConnectionShardUrls' : 'editsObjectShardUrls'].push(next.url)
      })
      if (isC) v.connectionHead = next as any
      else v.objectHead = next as any
      await vi.waitFor(() => expect(next.listenerCount('change'), 'void-run guard: attached').toBeGreaterThan(before), { timeout: 5_000 })
      await settleWrites()
    }
    const carriedRecord = async (id: string, seen: Record<string, unknown>, over: Record<string, unknown> = {}) => {
      const { durabilityKvStore } = await import('./durabilityNamespace')
      await durabilityKvStore().set('pending-entity-intents:v4:tab:dead-tab', [{
        workspaceKey: KEY, revision: 1, recordedAt: 1_000, kind, op: 'upsert', id,
        snapshot: { ...clone(seen), [f]: 'A carried' }, baseline: clone(seen), typed: [f],
        carried: true, carriedTyped: [f], ...over,
      }])
      await durabilityKvStore().set('pending-entity-intents:v4:tabs', ['dead-tab'])
    }
    const witness = (planned: Record<string, any>) => {
      const ends = { 'o-x': { id: 'o-x', type: 'system', name: 'x' }, 'o-y': { id: 'o-y', type: 'system', name: 'y' } }
      serverAnswers.set('/api/model/durability-witness', {
        landscapeId: 'default', versionId: 'V1', absenceProvable: true, batches: {},
        objects: kind === 'object' ? clone(planned) : ends,
        connections: kind === 'connection' ? clone(planned) : {},
      })
    }
    const writtenThenTyped = async (records: Array<{ id: string; seen: any; over?: any }>) => {
      const { durabilityKvStore } = await import('./durabilityNamespace')
      await durabilityKvStore().set('pending-entity-intents:v4:tab:dead-tab', records.map(({ id, seen, over }, i) => ({
        workspaceKey: KEY, revision: i + 1, recordedAt: Date.now(), kind, op: 'upsert', id,
        snapshot: { ...clone(seen), [f]: 'A replayed', [g]: 'G unsent' }, baseline: clone(seen),
        carryBaseline: { ...clone(seen), [f]: 'A replayed' }, typed: [f, g], ...over,
      })))
      await durabilityKvStore().set('pending-entity-intents:v4:tabs', ['dead-tab'])
    }
    const pendingOne = async (n = 1) => {
      await vi.waitFor(() => expect(a.dirty(), 'void-run guard: pending').toBe(n), { timeout: 5_000 })
      await settleWrites()
    }

    it('carried pending; B received; connection lost; the colleague set P back unseen; compacted; seed P: P is taken and written', async () => {
      const v1 = versionGraph()
      const id = `${tag}-q2`
      const seen = a.entity(id, { description: 'v1 description' })
      const planned = { ...seen, description: 'P in the new version' }
      await carriedRecord(id, seen)
      a.putInOverlay(v1, id, planned)
      witness({ [id]: planned })
      const bridge = await import('./bridge')
      await boot(v1)
      bridge.__pauseWritesAsByHopForTest(true)
      try {
        await pendingOne()
        a.putInOverlay(v1, id, { ...planned, description: 'B by a colleague' })
        await settleWrites()
        repo.networkSubsystem.emit('peer-disconnected', { peerId: 'server-q2' } as any)
        repo.networkSubsystem.emit('peer', { peerId: 'server-q2', peerMetadata: {} } as any)
        removeOf(kind, v1, id)
        await settleWrites()
        await reseed(id, planned)
        expect.soft(a.shown(id)?.description, 'shown').toBe('P in the new version')
      } finally { bridge.__pauseWritesAsByHopForTest(false) }
      await editAnotherOf(kind, v1, `${id}-other`)
      await vi.waitFor(() => expect(a.doc(v1, id)?.[f]).toBe('A carried'), { timeout: 5_000 })
      expect(a.doc(v1, id)?.description, 'the document').toBe('P in the new version')
    }, 40_000)

    // The same family as « LIMIT » (rc15Triage.test.ts), for an ORDINARY
    // replay: a server answer asked before the replay read its base and
    // arriving after it. Red on develop e279bdd9c too (22/12/2026): noted in
    // the plan entry, with the V1 face; both need a freshness signal.
    it.fails('late answer: a replayed edit based on C2, then a server answer at a colleague\'s intermediate C1 never seen here: C2 stays', async () => {
      const v1 = versionGraph()
      const id = `${tag}-late15`
      const seen = a.entity(id, { description: 'C0' })
      await writtenThenTyped([{ id, seen, over: { snapshot: { ...clone(seen), [g]: 'G unsent' }, carryBaseline: undefined, typed: [g] } }])
      witness({ [id]: { ...seen, description: 'C2' } })
      const bridge = await import('./bridge')
      await boot(v1)
      bridge.__pauseWritesAsByHopForTest(true)
      try {
        await pendingOne()
        await reseed(id, { ...seen, description: 'C1' })
      } finally { bridge.__pauseWritesAsByHopForTest(false) }
      await editAnotherOf(kind, v1, `${id}-other`)
      await vi.waitFor(() => expect(a.doc(v1, id)?.[g]).toBe('G unsent'), { timeout: 5_000 })
      expect(a.doc(v1, id)?.description).toBe('C2')
    }, 40_000)

    // `keep`'s values outlived the carried edit.
    it('a carried edit planned and written, compacted; a colleague then sets, in this version, the value the old version had: it is taken and kept', async () => {
      const v1 = versionGraph()
      const id = `${tag}-c1`
      const seen = a.entity(id, { description: 'B of the old version' })
      const planned = { ...seen, description: 'A of the new version' }
      await carriedRecord(id, seen)
      witness({ [id]: planned })
      await boot(v1)
      await vi.waitFor(() => expect(a.doc(v1, id)?.[f], 'void-run guard: written').toBe('A carried'), { timeout: 5_000 })
      expect(a.doc(v1, id)?.description, 'void-run guard: planned over A').toBe('A of the new version')
      await settleWrites()
      removeOf(kind, v1, id)
      await settleWrites()
      await reseed(id, { ...planned, [f]: 'A carried', description: 'B of the old version' })
      expect.soft(a.shown(id)?.description, 'shown').toBe('B of the old version')
      await type(v1, id, { [g]: 'G typed' })
      expect(a.doc(v1, id)?.description, 'the document').toBe('B of the old version')
    }, 40_000)

    // The store still shows the value before a new
    // head's; a keystroke measured from the head's would read as typed there.
    it('written here, a new head brings B, a keystroke before the store shows B: the journal measures it from the value shown', async () => {
      const v1 = versionGraph()
      await boot(v1)
      const bridge = await import('./bridge')
      const id = `${tag}-c2`
      const v0 = a.entity(id, { description: 'A shown' })
      await reseed(id, v0)
      await type(v1, id, { [f]: 'A' })
      expect(pendingEntityIntents.releaseSent(KEY, 'default/V1', () => true), 'void-run guard: confirmed').toBeGreaterThanOrEqual(1)
      bridge.__pauseWritesAsByHopForTest(true)
      let shownThen: unknown
      try {
        await nextHead(v1, { [id]: { ...v0, [f]: 'A', description: 'B in the new head' } }, () => {
          shownThen = a.shown(id)?.description
          a.select(id)
          a.update(id, { [g]: 'G typed' })
        })
        await pendingOne()
        expect(shownThen, 'void-run guard: the store is behind the head').toBe('A shown')
        const record = a.journaled(id)
        expect(record?.snapshot?.[g], 'void-run guard: journaled').toBe('G typed')
        expect(record?.carryBaseline?.description ?? record?.baseline?.description).toBe('A shown')
      } finally { bridge.__pauseWritesAsByHopForTest(false) }
    }, 40_000)

    it('an edit pending across two new heads (H2, then H3), compacted, seeded from a copy at H2: not put back to H1', async () => {
      const v1 = versionGraph()
      await boot(v1)
      const bridge = await import('./bridge')
      const id = `${tag}-q3`
      const v0 = a.entity(id, { description: 'H1' })
      a.putInOverlay(v1, id, v0)
      await settleWrites()
      await reseed(id, v0)
      bridge.__pauseWritesAsByHopForTest(true)
      try {
        a.select(id)
        a.update(id, { [g]: 'G typed' })
        await pendingOne()
        await nextHead(v1, { [id]: { ...v0, description: 'H2' } })
        await nextHead(v1, { [id]: { ...v0, description: 'H3' } })
        expect(a.dirty(), 'void-run guard: still pending').toBe(1)
        removeOf(kind, v1, id)
        await settleWrites()
        await reseed(id, { ...v0, description: 'H2' })
        expect.soft(a.shown(id)?.description, 'shown').not.toBe('H1')
      } finally { bridge.__pauseWritesAsByHopForTest(false) }
      await editAnotherOf(kind, v1, `${id}-other`)
      await vi.waitFor(() => expect(a.doc(v1, id)?.[g]).toBe('G typed'), { timeout: 5_000 })
      expect(a.doc(v1, id)?.description, 'the document').not.toBe('H1')
    }, 40_000)

    it('written, deleted here, re-added (undo), compacted, seeded from a copy behind: the re-added value stays', async () => {
      const v1 = versionGraph()
      await boot(v1)
      const id = `${tag}-q4`
      const v0 = a.entity(id)
      await reseed(id, v0)
      await type(v1, id, { [f]: 'A mine' })
      const held = a.shown(id)
      const key = kind === 'connection' ? 'connections' : 'objects'
      const delKey = kind === 'connection' ? 'pendingDeletedConnectionIds' : 'pendingDeletedObjectIds'
      useModelStore.setState({ selectedItems: [], [key]: (useModelStore.getState() as any)[key].filter((e: any) => e.id !== id), [delKey]: [id] } as any)
      await settleWrites()
      useModelStore.setState({ [key]: [...(useModelStore.getState() as any)[key], { ...held, [g]: 're-added' }], [delKey]: [] } as any)
      await vi.waitFor(() => expect(a.doc(v1, id)?.[g], 'void-run guard: re-added').toBe('re-added'), { timeout: 5_000 })
      await settleWrites()
      removeOf(kind, v1, id)
      await settleWrites()
      await reseed(id, v0)
      await type(v1, id, { description: 'then typed' })
      expect({ f: a.doc(v1, id)?.[f] }).toEqual({ f: 'A mine' })
    }, 40_000)

    it('undo then redo, each written: the last value stays over every older copy, and a colleague\'s new one is taken', async () => {
      const v1 = versionGraph()
      await boot(v1)
      const id = `${tag}-q5`
      const v0 = a.entity(id)
      await reseed(id, v0)
      await type(v1, id, { [f]: 'A' })
      await type(v1, id, { [f]: 'drawn' })
      removeOf(kind, v1, id)
      await settleWrites()
      await reseed(id, { ...v0, [f]: 'A' })
      expect(a.shown(id)?.[f], 'the undo stays').toBe('drawn')
      await type(v1, id, { [f]: 'A' })
      removeOf(kind, v1, id)
      await settleWrites()
      await reseed(id, v0)
      expect(a.shown(id)?.[f], 'the redo stays').toBe('A')
      await reseed(id, { ...v0, [f]: 'C colleague' })
      expect(a.shown(id)?.[f]).toBe('C colleague')
    }, 40_000)

    it('multi-field, a field removed, a colleague\'s field in the same stale copy: each its own rule', async () => {
      const v1 = versionGraph()
      await boot(v1)
      const id = `${tag}-q6`
      const v0 = a.entity(id, { url: 'http://old' })
      await reseed(id, v0)
      await type(v1, id, { [f]: 'A', url: undefined, description: 'D mine' })
      removeOf(kind, v1, id)
      await settleWrites()
      await reseed(id, { ...v0, description: 'D colleague', tags: ['t1'] })
      await type(v1, id, { [g]: 'G' })
      const d = a.doc(v1, id)
      expect({ f: d?.[f], url: d?.url, description: d?.description, tags: d?.tags }).toEqual({ f: 'A', url: undefined, description: 'D colleague', tags: ['t1'] })
    }, 40_000)

    it('another session of the same page (other documents): an old value there is not corrected', async () => {
      const v1 = versionGraph()
      await boot(v1)
      const id = `${tag}-q8`
      const v0 = a.entity(id)
      await reseed(id, v0)
      await type(v1, id, { [f]: 'A' })
      const v2 = versionGraph()
      await reload(v2)
      await reseed(id, v0)
      expect(a.shown(id)?.[f]).toBe('drawn')
    }, 40_000)

    it('a carried edit, seeded, then carried again to a third version: the edit and each colleague\'s field of the last version', async () => {
      const v1 = versionGraph()
      const v2 = versionGraph()
      const id = `${tag}-q9`
      const seen = a.entity(id, { description: 'v0 description' })
      await carriedRecord(id, seen)
      const planned = { ...seen, description: 'P' }
      witness({ [id]: planned })
      const bridge = await import('./bridge')
      await boot(v1)
      bridge.__pauseWritesAsByHopForTest(true)
      await pendingOne()
      await reseed(id, { ...planned, description: 'compacted', tags: ['t1'] })
      const inV2 = { ...planned, description: 'in V2' }
      a.putInOverlay(v2, id, inV2)
      if (kind === 'connection') v2.objectHead.change((doc: any) => { doc.objects['o-x'] = { id: 'o-x', name: 'x' }; doc.objects['o-y'] = { id: 'o-y', name: 'y' } })
      let answer: (v: string) => void = () => undefined
      vi.spyOn(repoModule, 'askCurrentVersion').mockImplementation(() => new Promise((resolve) => { answer = resolve as any }) as any)
      vi.spyOn(repoModule, 'getRootHandle').mockImplementation(async () => {
        rememberResolvedWorkspace(REF, { landscapeId: 'default', versionId: 'V2' }, { from: 'root-fetch', rootUrl: v2.root.url })
        return v2.root as any
      })
      vi.spyOn(repoModule, 'findModelMetaHandle').mockResolvedValue(v2.meta as any)
      vi.spyOn(repoModule, 'getRegistryShardHandles').mockResolvedValue([v2.shard] as any)
      const { noteWorkspaceBinding } = await import('./workspaceBinding')
      noteWorkspaceBinding({ landscapeId: 'default', versionId: 'V2' }, {})
      bridge.__pauseWritesAsByHopForTest(false)
      answer('V2')
      await vi.waitFor(() => expect(a.doc(v2, id)?.[f], 'carried to V2').toBe('A carried'), { timeout: 12_000 })
      await settleWrites()
      const { loadRepointOverrides } = await import('./repointOverrides')
      const rows = (await loadRepointOverrides(await rowsKv())).filter((row) => row.entityId === id).map((row) => row.path[2])
      expect({ description: a.doc(v2, id)?.description, rows }).toEqual({ description: 'in V2', rows: [] })
    }, 40_000)

    it('a series of writes then two seeds from two older copies with an edit pending, three colleagues\' fields: nothing goes back', async () => {
      const v1 = versionGraph()
      await boot(v1)
      const bridge = await import('./bridge')
      const id = `${tag}-q10`
      const v0 = a.entity(id)
      await reseed(id, v0)
      for (const x of ['A1', 'A2', 'A3']) await type(v1, id, { [f]: x })
      removeOf(kind, v1, id)
      await settleWrites()
      bridge.__pauseWritesAsByHopForTest(true)
      try {
        a.select(id)
        a.update(id, { [g]: 'G' })
        await settleWrites()
        await reseed(id, { ...v0, [f]: 'A2', tags: ['t1'] })
        await reseed(id, { ...v0, [f]: 'A1', tags: ['t1'], description: 'by the second' })
        expect(a.shown(id)?.[f]).toBe('A3')
      } finally { bridge.__pauseWritesAsByHopForTest(false) }
      await editAnotherOf(kind, v1, `${id}-other`)
      await vi.waitFor(() => expect(a.doc(v1, id)?.[g]).toBe('G'), { timeout: 5_000 })
      const d = a.doc(v1, id)
      expect({ f: d?.[f], tags: d?.tags, description: d?.description }).toEqual({ f: 'A3', tags: ['t1'], description: 'by the second' })
    }, 40_000)

    it('a colleague deletes the entity, another recreates it at the old value (received): the old value is taken from the copy', async () => {
      const v1 = versionGraph()
      await boot(v1)
      const id = `${tag}-q12`
      const v0 = a.entity(id)
      await reseed(id, v0)
      await type(v1, id, { [f]: 'A' })
      a.drop(id)
      removeOf(kind, v1, id)
      await settleWrites()
      a.putInOverlay(v1, id, v0)
      await settleWrites()
      removeOf(kind, v1, id)
      await settleWrites()
      await reseed(id, v0)
      expect(a.shown(id)?.[f]).toBe('drawn')
    }, 40_000)

    it('an edit pending, B received, compacted, seeded from a copy behind B: B stays', async () => {
      const v1 = versionGraph()
      await boot(v1)
      const bridge = await import('./bridge')
      const id = `${tag}-q14`
      const v0 = a.entity(id)
      a.putInOverlay(v1, id, v0)
      await settleWrites()
      await reseed(id, v0)
      bridge.__pauseWritesAsByHopForTest(true)
      try {
        a.select(id)
        a.update(id, { [g]: 'G' })
        await pendingOne()
        a.putInOverlay(v1, id, { ...v0, description: 'B colleague' })
        await settleWrites()
        removeOf(kind, v1, id)
        await settleWrites()
        await reseed(id, v0)
        expect(a.shown(id)?.description).toBe('B colleague')
      } finally { bridge.__pauseWritesAsByHopForTest(false) }
    }, 40_000)

    it('written here, a new head brings B, compacted, seeded from a copy at my value: B stays', async () => {
      const v1 = versionGraph()
      await boot(v1)
      const id = `${tag}-q15`
      const v0 = a.entity(id)
      await reseed(id, v0)
      await type(v1, id, { [f]: 'A' })
      await nextHead(v1, { [id]: { ...v0, [f]: 'B colleague' } })
      removeOf(kind, v1, id)
      await settleWrites()
      await reseed(id, { ...v0, [f]: 'A' })
      expect(a.shown(id)?.[f]).toBe('B colleague')
    }, 40_000)

    it('written here, compacted, seeded twice in a row from the copy behind: my value stays', async () => {
      const v1 = versionGraph()
      await boot(v1)
      const id = `${tag}-q16`
      const v0 = a.entity(id)
      await reseed(id, v0)
      await type(v1, id, { [f]: 'A' })
      removeOf(kind, v1, id)
      await settleWrites()
      await reseed(id, v0)
      await reseed(id, v0)
      expect(a.shown(id)?.[f]).toBe('A')
    }, 40_000)

    it('written in one session; in the next one, other documents, A then drawn are read: drawn is shown', async () => {
      const v1 = versionGraph()
      await boot(v1)
      const id = `${tag}-q17`
      const v0 = a.entity(id)
      await reseed(id, v0)
      await type(v1, id, { [f]: 'A' })
      await reload(versionGraph())
      await reseed(id, { ...v0, [f]: 'A' })
      await reseed(id, v0)
      expect(a.shown(id)?.[f]).toBe('drawn')
    }, 40_000)

    // ----
    /** « a », « ab », « abc » written and confirmed, compacted, G typed, dead. Returns the record. */
    const threeThenDead = async (id: string) => {
      const v = versionGraph()
      await boot(v)
      const bridge = await import('./bridge')
      const v0 = a.entity(id)
      await reseed(id, v0)
      for (const x of ['a', 'ab', 'abc']) await type(v, id, { [f]: x })
      expect(pendingEntityIntents.releaseSent(KEY, 'default/V1', () => true), 'void-run guard: confirmed').toBeGreaterThanOrEqual(1)
      removeOf(kind, v, id)
      await settleWrites()
      bridge.__pauseWritesAsByHopForTest(true)
      a.select(id)
      a.update(id, { [g]: 'G unsent' })
      await settleWrites()
      const record = clone(a.journaled(id))
      expect([record?.snapshot?.[f], record?.fieldMarks?.[f]], 'void-run guard').toEqual(['abc', undefined])
      await die(onDisk(id))
      return { v0, record }
    }
    /** The page dies; `records` are what a dead tab left on disk. */
    const die = async (records: unknown[]) => {
      const bridge = await import('./bridge')
      bridge.stopBridge()
      bridge.__pauseWritesAsByHopForTest(false)
      await settleWrites()
      resetStores()
      pendingEntityIntents.__forgetInMemoryForTest(KEY)
      __setWorkspaceKvBaseForTest(createMemoryKvStore())
      const { durabilityKvStore } = await import('./durabilityNamespace')
      await durabilityKvStore().set('pending-entity-intents:v4:tab:dead-tab', clone(records))
      await durabilityKvStore().set('pending-entity-intents:v4:tabs', ['dead-tab'])
    }
    const replayWritten = async (v: Graph, id: string) => {
      await editAnotherOf(kind, v, `${id}-other`)
      await vi.waitFor(() => expect(a.doc(v, id)?.[g], 'the replay was written').toBe('G unsent'), { timeout: 5_000 })
      return a.doc(v, id)?.[f]
    }

    it.each([false, true])('two crashes in a row (a keystroke between them: %s), then a copy still at « ab »: « abc » stays', async (keystroke) => {
      const id = `${tag}-r3-${keystroke}`
      const { v0 } = await threeThenDead(id)
      const between = versionGraph()
      serverAnswers.clear()
      await bootReplayPaused(kind, between, id)
      if (keystroke) {
        await reseed(id, { ...v0, [f]: 'a' })
        a.select(id)
        a.update(id, { description: 'typed between' })
        await settleWrites()
      }
      const record = clone(a.journaled(id))
      expect(record?.snapshot?.[g], 'void-run guard').toBe('G unsent')
      await die(onDisk(id))
      const v1 = versionGraph()
      serverAnswers.clear()
      witnessAnswers(kind, id, { ...v0, [f]: 'ab' })
      await boot(v1)
      expect(await replayWritten(v1, id)).toBe('abc')
      if (keystroke) expect(a.doc(v1, id)?.description).toBe('typed between')
    }, 60_000)

    // Develop wrote « abc » over it. « abc » is confirmed: what comes after it stays.
    it('a real colleague sets « ab » after « abc » (received through the overlay before the replay is written): their « ab » stays', async () => {
      const id = `${tag}-r4`
      const { v0 } = await threeThenDead(id)
      const v1 = versionGraph()
      serverAnswers.clear()
      const bridge = await bootReplayPaused(kind, v1, id)
      a.putInOverlay(v1, id, { ...v0, [f]: 'ab', description: 'by the same colleague' })
      await settleWrites()
      bridge.__pauseWritesAsByHopForTest(false)
      expect(await replayWritten(v1, id)).toBe('ab')
      expect(a.doc(v1, id)?.description).toBe('by the same colleague')
    }, 40_000)

    // Values the page (or a sibling tab) had seen and the abandoned
    // V1 list lacked. The two « read » cases lost the user's text there.
    /** Everything written is confirmed and compacted, then G is typed and the page dies. */
    const confirmTypeGAndDie = async (v: Graph, id: string): Promise<any> => {
      expect(pendingEntityIntents.releaseSent(KEY, 'default/V1', () => true), 'void-run guard: confirmed').toBeGreaterThanOrEqual(1)
      removeOf(kind, v, id)
      await settleWrites()
      const bridge = await import('./bridge')
      bridge.__pauseWritesAsByHopForTest(true)
      a.select(id)
      a.update(id, { [g]: 'G unsent' })
      await settleWrites()
      const raw = a.journaled(id)
      const record = structuredClone(raw)
      await die(onDisk(id))
      return record
    }
    const replayOver = async (id: string, late: Record<string, unknown>) => {
      const v1 = versionGraph()
      serverAnswers.clear()
      witnessAnswers(kind, id, late)
      await boot(v1)
      await replayWritten(v1, id)
      return a.doc(v1, id)
    }

    it('the overlay held C1 at boot, compacted, the server then answers C2, « A » typed and confirmed, G typed, crash: a copy still at C1 does not replace « A »', async () => {
      const v = versionGraph()
      const id = `${tag}-w1`
      const v0 = a.entity(id)
      a.putInOverlay(v, id, { ...v0, [f]: 'C1' })
      await boot(v)
      await settleWrites()
      removeOf(kind, v, id)
      await settleWrites()
      await reseed(id, { ...v0, [f]: 'C2' })
      await type(v, id, { [f]: 'A' })
      const record = await confirmTypeGAndDie(v, id)
      expect(record.fieldMarks?.[f], 'void-run guard').toBeUndefined()
      expect((await replayOver(id, { ...v0, [f]: 'C1' }))?.[f]).toBe('A')
    }, 40_000)

    it.each(['read', 'received'])('a field ABSENT in the first copy (%s), then set by a colleague, then typed here and confirmed, G typed, crash: a copy still without it does not remove my value', async (how) => {
      const v = versionGraph()
      await boot(v)
      const id = `${tag}-w5-${how}`
      const v0 = a.entity(id)
      if (how === 'read') {
        await reseed(id, v0)
        await reseed(id, { ...v0, url: 'http://colleague' })
      } else {
        a.putInOverlay(v, id, v0)
        await settleWrites()
        a.putInOverlay(v, id, { ...v0, url: 'http://colleague' })
        await settleWrites()
        removeOf(kind, v, id)
        await settleWrites()
        await reseed(id, { ...v0, url: 'http://colleague' })
      }
      await type(v, id, { url: 'http://mine' })
      const record = await confirmTypeGAndDie(v, id)
      expect([record.snapshot.url, record.fieldMarks?.url], 'void-run guard').toEqual(['http://mine', undefined])
      expect((await replayOver(id, v0))?.url).toBe('http://mine')
    }, 40_000)

    it('two dead tabs of one browser: the first wrote « a », « ab », « abc »; the second, newer, saw only « abc » and typed G: a copy at « ab » does not replace « abc »', async () => {
      const id = `${tag}-w3`
      const seen = a.entity(id)
      const { durabilityKvStore } = await import('./durabilityNamespace')
      const rec = (tab: string, at: number, field: string, base: unknown, value: string, passed: string[]) => ({
        v: 5, workspaceKey: KEY, kind, op: 'upsert', id, origin: 'default/V1', tab, episode: 1, revision: 1, recordedAt: at,
        snapshot: { ...clone(seen), [f]: 'abc', [field]: value }, baseline: clone(seen), outs: [], offered: {},
        texts: { [field]: { value, base: JSON.stringify(base ?? null), over: [JSON.stringify(base ?? null)], revision: 1, at } },
        passed: { [f]: passed.map((text) => JSON.stringify(text)) },
      })
      await durabilityKvStore().set('pending-entity-intents:v5:tab:tab-1', [rec('tab-1', 1_000, 'description', (seen as any).description, 'D of tab 1', [(seen as any)[f], 'a', 'ab'])])
      await durabilityKvStore().set('pending-entity-intents:v5:tab:tab-2', [rec('tab-2', 2_000, g, undefined, 'G unsent', [(seen as any)[f]])])
      await durabilityKvStore().set('pending-entity-intents:v5:tabs', ['tab-1', 'tab-2'])
      expect((await replayOver(id, { ...seen, [f]: 'ab' }))?.[f]).toBe('abc')
    }, 40_000)

    it('the server is down, the COMPLETE offline copy answers a value never known here: it is shown, and the written field stays owed to its author', async () => {
      const id = `${tag}-r5`
      const seen = a.entity(id)
      await writtenThenTyped([{ id, seen }])
      const v1 = versionGraph()
      await bootReplayPaused(kind, v1, id)
      const copy = { ...seen, [f]: 'never known here' }
      const paged = await import('../modelQuery/paged')
      paged.__setPagedEntityCacheForTest({ getEntities: async () => ({
        coverage: 'full', entities: kind === 'object' ? [clone(copy)] : [], connections: kind === 'connection' ? [clone(copy)] : [],
      }) } as any)
      __setServerFetchForTest(async () => { throw new TypeError('Failed to fetch') })
      // The index is asked first; it holds what the replay fed it.
      const { workspaceKvStore } = await import('../modelQuery/kvStore')
      await workspaceKvStore().del(`${kind === 'connection' ? 'c' : 'o'}:${id}`)
      try {
        a.drop(id)
        await settleWrites()
        const found = await a.lookup(id)
        expect(found?.[f], 'void-run guard: the complete copy answered').toBe('never known here')
        await a.seed(found)
        // Rule A: as when the server answers it.
        expect(a.shown(id)?.[f], 'shown').toBe('never known here')
        expect(pendingEntityIntents.folded(KEY).find((r) => r.id === id)).toMatchObject({ typed: expect.arrayContaining([f]), snapshot: { [f]: 'A replayed' } })
      } finally { paged.__setPagedEntityCacheForTest(null as any) }
    }, 40_000)

    if (kind === 'object') it.each(['server-miss', 'server-down'])('the sidebar\'s own read (lookupMany), %s, the local index answers a value never known here: it is shown, and the written field stays owed to its author', async (how) => {
      const id = `${tag}-r6-${how}`
      const seen = a.entity(id)
      await writtenThenTyped([{ id, seen }])
      const v1 = versionGraph()
      await bootReplayPaused(kind, v1, id)
      const { workspaceKvStore } = await import('../modelQuery/kvStore')
      await workspaceKvStore().set(`o:${id}`, { ...clone(seen), [f]: 'never known here' })
      if (how === 'server-down') __setServerFetchForTest(async () => { throw new TypeError('Failed to fetch') })
      else __setServerFetchForTest(async () => new Response(JSON.stringify({ objects: [], groups: [], entities: [], items: [] }), { status: 200, headers: { 'content-type': 'application/json' } }))
      a.drop(id)
      await settleWrites()
      const { getModelQuery } = await import('../modelQuery')
      const found: any = (await getModelQuery().lookupMany([id])).get(id)
      expect(found?.[f], 'void-run guard: the index answered').toBe('never known here')
      await a.seed(found)
      expect(a.shown(id)?.[f]).toBe('never known here')
      expect(pendingEntityIntents.folded(KEY).find((r) => r.id === id)).toMatchObject({ typed: expect.arrayContaining([f]), snapshot: { [f]: 'A replayed' } })
    }, 40_000)


    // ---- five holes the mutation battery showed ----
    /** A carried edit of f, planned over `description: 'P'` which the overlay
     * holds, stays pending while `meanwhile` runs, then is written. Returns
     * the document's entry. `V1d` is the old version's description. */
    const whileCarriedPending = async (
      id: string,
      meanwhile: (v1: Graph, planned: any) => Promise<void>,
      over: (seen: any) => Record<string, unknown> = () => ({}),
    ) => {
      const v1 = versionGraph()
      const seen = a.entity(id, { description: 'V1d' })
      const planned = { ...seen, description: 'P' }
      await carriedRecord(id, seen, over(seen))
      a.putInOverlay(v1, id, planned)
      witness({ [id]: planned })
      const bridge = await import('./bridge')
      await boot(v1)
      bridge.__pauseWritesAsByHopForTest(true)
      try {
        await pendingOne()
        await meanwhile(v1, planned)
      } finally { bridge.__pauseWritesAsByHopForTest(false) }
      await editAnotherOf(kind, v1, `${id}-other`)
      await vi.waitFor(() => expect(a.doc(v1, id)?.[f], 'void-run guard: the carried edit written').toBe('A carried'), { timeout: 5_000 })
      return a.doc(v1, id)
    }
    /** The connection is lost, then back: a change may have been missed. */
    const lostConnection = () => {
      repo.networkSubsystem.emit('peer-disconnected', { peerId: 'server-z' } as any)
      repo.networkSubsystem.emit('peer', { peerId: 'server-z', peerMetadata: {} } as any)
    }

    it('carried pending; a colleague sets the old version\'s value, then D (both received); connection lost, compacted, then a copy at the old version\'s value: it is taken', async () => {
      const id = `${tag}-z1`
      const written = await whileCarriedPending(id, async (v1, planned) => {
        a.putInOverlay(v1, id, { ...planned, description: 'V1d' })
        await settleWrites()
        a.putInOverlay(v1, id, { ...planned, description: 'D colleague' })
        await settleWrites()
        lostConnection()
        removeOf(kind, v1, id)
        await settleWrites()
        await reseed(id, { ...planned, description: 'V1d' })
        expect.soft(a.shown(id)?.description, 'shown').toBe('V1d')
      })
      expect(written?.description, 'the document').toBe('V1d')
    }, 40_000)

    it('carried pending, compacted, seeded at P; connection lost, then a copy at the old version\'s value: it is taken', async () => {
      const id = `${tag}-z2`
      const written = await whileCarriedPending(id, async (v1, planned) => {
        removeOf(kind, v1, id)
        await settleWrites()
        await reseed(id, planned)
        lostConnection()
        await reseed(id, { ...planned, description: 'V1d' })
        expect.soft(a.shown(id)?.description, 'shown').toBe('V1d')
      })
      expect(written?.description, 'the document').toBe('V1d')
    }, 40_000)

    it('written here, compacted, a colleague\'s newer value READ, then a copy from before my write: the colleague\'s value stays, not mine', async () => {
      const v1 = versionGraph()
      await boot(v1)
      const id = `${tag}-z7`
      const v0 = a.entity(id)
      await reseed(id, v0)
      await type(v1, id, { [f]: 'A' })
      removeOf(kind, v1, id)
      await settleWrites()
      await reseed(id, { ...v0, [f]: 'C colleague' })
      expect(a.shown(id)?.[f], 'void-run guard: C read').toBe('C colleague')
      await reseed(id, v0)
      expect.soft(a.shown(id)?.[f], 'shown').toBe('C colleague')
      await type(v1, id, { [g]: 'G typed' })
      expect(a.doc(v1, id)?.[f], 'the document').toBe('C colleague')
    }, 40_000)

    it('a carried record whose carry baseline moved past its baseline; compacted, seeded from a copy at the carry baseline\'s value: P stays', async () => {
      const id = `${tag}-z8`
      const written = await whileCarriedPending(id, async (v1, planned) => {
        removeOf(kind, v1, id)
        await settleWrites()
        await reseed(id, { ...planned, description: 'V1d' })
        expect.soft(a.shown(id)?.description, 'shown').toBe('P')
      }, (seen) => ({ baseline: { ...clone(seen), description: 'V0d' }, carryBaseline: clone(seen) }))
      expect(written?.description, 'the document').toBe('P')
    }, 40_000)

    // Found by the browser bench (22/12/2026), red on develop too: the
    // selection's first copy came back on screen once the entry was compacted.
    it.each(['mine', 'a colleague\'s'])('selected, written, compacted, then the window is projected again: the last value of the documents (%s) stays shown, and the next edit is built on it', async (whose) => {
      const v1 = versionGraph()
      // The active diagram has no server render (404) and does not hold the entity.
      reads.fetchDiagramRender.mockResolvedValue(undefined)
      await boot(v1)
      useModelStore.setState({ currentDiagramId: `${tag}-p1-diagram` } as any)
      await settleWrites()
      const id = `${tag}-p1-${whose.length}`
      const v0 = a.entity(id)
      await reseed(id, v0)
      await type(v1, id, { [f]: 'A' })
      const last = whose === 'mine' ? 'A' : 'B colleague'
      if (whose !== 'mine') {
        a.putInOverlay(v1, id, { ...v0, [f]: last })
        await settleWrites()
      }
      serverAnswers.set(a.path(id), a.wrap({ ...clone(v0), [f]: last }))
      removeOf(kind, v1, id)
      await settleWrites()
      const projected = vi.fn()
      const stop = useModelStore.subscribe((state, before) => { if (state.objects !== before.objects && state.connections !== before.connections) projected() })
      expect(useModelStore.getState().currentDiagramId, 'void-run guard: a diagram is active').toBeTruthy()
      try {
        // Another diagram opened: same projection as the live refresh's.
        useModelStore.setState({ currentDiagramId: `${tag}-p1-other` } as any)
        await vi.waitFor(() => expect(projected, 'void-run guard: the window was projected again').toHaveBeenCalled(), { timeout: 8_000 })
      } finally { stop() }
      await settleWrites()
      expect.soft(a.shown(id)?.[f], 'shown').toBe(last)
      await type(v1, id, { [g]: 'G typed' })
      expect(a.doc(v1, id)?.[f], 'the document').toBe(last)
    }, 40_000)

    it('selected, written, retyped and not yet written when the compaction passes, then the window is projected again: what is being typed stays shown and is written', async () => {
      const v1 = versionGraph()
      reads.fetchDiagramRender.mockResolvedValue(undefined)
      await boot(v1)
      useModelStore.setState({ currentDiagramId: `${tag}-p2-diagram` } as any)
      await settleWrites()
      const bridge = await import('./bridge')
      const id = `${tag}-p2`
      const v0 = a.entity(id)
      await reseed(id, v0)
      await type(v1, id, { [f]: 'A' })
      bridge.__pauseWritesAsByHopForTest(true)
      try {
        a.update(id, { [f]: 'A being typed' })
        await settleWrites()
        expect(a.dirty(), 'void-run guard: the edit is pending').toBe(1)
        serverAnswers.set(a.path(id), a.wrap({ ...clone(v0), [f]: 'A' }))
        removeOf(kind, v1, id)
        await settleWrites()
        expect(a.doc(v1, id), 'void-run guard: compacted').toBeUndefined()
        const projected = vi.fn()
        const stop = useModelStore.subscribe((state, before) => { if (state.objects !== before.objects && state.connections !== before.connections) projected() })
        try {
          useModelStore.setState({ currentDiagramId: `${tag}-p2-other` } as any)
          await vi.waitFor(() => expect(projected, 'void-run guard: the window was projected again').toHaveBeenCalled(), { timeout: 8_000 })
        } finally { stop() }
        await settleWrites()
        expect.soft(a.shown(id)?.[f], 'shown').toBe('A being typed')
      } finally { bridge.__pauseWritesAsByHopForTest(false) }
      await editAnotherOf(kind, v1, `${id}-other`)
      await vi.waitFor(() => expect(a.doc(v1, id)?.[f], 'the document').toBe('A being typed'), { timeout: 5_000 })
    }, 40_000)

    /** The window projected again on another (empty) diagram. */
    async function projectAgain(name: string): Promise<void> {
      const projected = vi.fn()
      const stop = useModelStore.subscribe((state, before) => { if (state.objects !== before.objects && state.connections !== before.connections) projected() })
      try {
        useModelStore.setState({ currentDiagramId: `${tag}-${name}` } as any)
        await vi.waitFor(() => expect(projected, 'void-run guard: the window was projected again').toHaveBeenCalled(), { timeout: 8_000 })
      } finally { stop() }
      await settleWrites()
    }

    it('selected from a server copy NEWER than the overlay replica, then the entry is folded: the newer value stays, and the next edit does not write the older one', async () => {
      const v1 = versionGraph()
      reads.fetchDiagramRender.mockResolvedValue(undefined)
      await boot(v1)
      const id = `${tag}-p4`
      const v0 = a.entity(id)
      await reseed(id, { ...v0, [f]: 'C newer' })
      a.putInOverlay(v1, id, { ...v0, [f]: 'B older' })
      await settleWrites()
      expect(a.shown(id)?.[f], 'void-run guard: the overlay arrived').toBe('B older')
      removeOf(kind, v1, id)
      await settleWrites()
      await projectAgain('p4-other')
      expect.soft(a.shown(id)?.[f], 'shown').toBe('C newer')
      await type(v1, id, { [g]: 'G typed' })
      expect(a.doc(v1, id)?.[f], 'the document').toBe('C newer')
    }, 40_000)

    it('a name typed slowly, one write per letter past the memory\'s cap, compacted, projected again: the last one stays, and the next edit is built on it', async () => {
      const v1 = versionGraph()
      reads.fetchDiagramRender.mockResolvedValue(undefined)
      await boot(v1)
      const id = `${tag}-p7`
      await reseed(id, a.entity(id))
      a.select(id)
      let text = ''
      for (const letter of 'abcdefghijklmnopqrst') {
        text += letter
        a.update(id, { [f]: text })
        await vi.waitFor(() => expect(a.doc(v1, id)?.[f], 'void-run guard: one write per letter').toBe(text), { timeout: 5_000, interval: 10 })
      }
      await settleWrites()
      removeOf(kind, v1, id)
      await settleWrites()
      await projectAgain('p7-other')
      expect.soft(a.shown(id)?.[f], 'shown').toBe(text)
      await type(v1, id, { [g]: 'G typed' })
      expect(a.doc(v1, id)?.[f], 'the document').toBe(text)
    }, 40_000)

    it('written, the connection lost, a colleague puts the first value back and it is folded, reconnected, projected again: that value is shown, as on develop', async () => {
      const v1 = versionGraph()
      reads.fetchDiagramRender.mockResolvedValue(undefined)
      await boot(v1)
      const id = `${tag}-p6`
      const v0 = a.entity(id)
      await reseed(id, v0)
      await type(v1, id, { [f]: 'A' })
      repo.networkSubsystem.emit('peer-disconnected', { peerId: 'server' } as any)
      await settleWrites()
      // The return to v0 and the fold reach the tab as one change: it sees the entry leave.
      removeOf(kind, v1, id)
      await settleWrites()
      await projectAgain('p6-other')
      expect(a.shown(id)?.[f], 'shown').toBe('drawn')
    }, 40_000)

    // LIMIT, as on develop: with no write of this tab, nothing says whether the
    // copy selected here or the overlay's value is the newer one (the server-copy case below is the
    // other side of the same doubt), so the copy stays.
    it.fails('never written here, a colleague changes the field through the overlay, compacted, projected again: the colleague\'s value stays', async () => {
      const v1 = versionGraph()
      reads.fetchDiagramRender.mockResolvedValue(undefined)
      await boot(v1)
      const id = `${tag}-p8`
      const v0 = a.entity(id)
      await reseed(id, v0)
      a.putInOverlay(v1, id, { ...v0, [f]: 'B colleague' })
      await settleWrites()
      const arrived = a.shown(id)?.[f]
      removeOf(kind, v1, id)
      await settleWrites()
      await projectAgain('p8-other')
      // A void run must not read as the expected failure.
      if (arrived !== 'B colleague') return
      expect(a.shown(id)?.[f], 'shown').toBe('B colleague')
    }, 40_000)

    // The display after a compaction (22-23/12/2026).
    const deep = { properties: { k: '1', z: '1' }, tagOrder: ['t1'] }
    const pick = (e: any, ...keys: string[]) => Object.fromEntries(keys.map((k) => [k, e?.[k] === undefined ? '(absent)' : clone(e[k])]))
    const emit = (event: string) => repo.networkSubsystem.emit(event as any, { peerId: 'server-qa8', peerMetadata: {} } as any)

    it('a colleague changes other fields (one deep, one ADDED), this tab writes a deep field too; folded, projected, next edit: every last value stays', async () => {
      const v1 = versionGraph()
      reads.fetchDiagramRender.mockResolvedValue(undefined)
      await boot(v1)
      const id = `${tag}-s1`
      await reseed(id, a.entity(id, deep))
      await type(v1, id, { [f]: 'A' })
      a.putInOverlay(v1, id, { ...clone(a.doc(v1, id)), description: 'D colleague', properties: { k: '2', z: '1' }, status: 'live' })
      await settleWrites()
      await type(v1, id, { tagOrder: ['t1', 't2'] })
      removeOf(kind, v1, id)
      await settleWrites()
      await projectAgain('s1-other')
      const want = { [f]: 'A', description: 'D colleague', properties: { k: '2', z: '1' }, status: 'live', tagOrder: ['t1', 't2'] }
      expect.soft(pick(a.shown(id), ...Object.keys(want)), 'shown').toEqual(want)
      await type(v1, id, { [g]: 'G typed' })
      expect.soft(pick(a.doc(v1, id), ...Object.keys(want)), 'the document').toEqual(want)
    }, 60_000)

    it.fails('LIMIT, a mix develop does not make (it loses both): two fields that go together written, connection lost and back, one of them written again, folded, projected, next edit: both stay', async () => {
      const v1 = versionGraph()
      reads.fetchDiagramRender.mockResolvedValue(undefined)
      await boot(v1)
      const id = `${tag}-s5`
      const [one, two] = kind === 'connection' ? ['toId', 'waypoints'] : ['parentId', 'position']
      const at = (n: number): any => (kind === 'connection'
        ? { toId: `o-end${n > 1 ? 1 : n}`, waypoints: [{ x: n, y: n }] }
        : { parentId: `p${n > 1 ? 1 : n}`, position: { x: n, y: n } })
      await reseed(id, a.entity(id, at(0)))
      await type(v1, id, { [one]: at(1)[one] })
      emit('peer-disconnected')
      emit('peer')
      await settleWrites()
      await type(v1, id, { [two]: at(2)[two] })
      removeOf(kind, v1, id)
      await settleWrites()
      await projectAgain('s5-other')
      expect.soft(JSON.stringify(pick(a.shown(id), one, two)), 'shown').toBe(JSON.stringify(at(2)))
      await type(v1, id, { [g]: 'G typed' })
      expect.soft(JSON.stringify(pick(a.doc(v1, id), one, two)), 'the document').toBe(JSON.stringify(at(2)))
    }, 60_000)

    it('projected (A), then a colleague puts the FIRST value back, received, folded, projected again; then C received, folded, projected', async () => {
      const v1 = versionGraph()
      reads.fetchDiagramRender.mockResolvedValue(undefined)
      await boot(v1)
      const id = `${tag}-s6`
      const v0 = a.entity(id, deep)
      await reseed(id, v0)
      await type(v1, id, { properties: { k: 'A' } })
      removeOf(kind, v1, id)
      await settleWrites()
      await projectAgain('s6-1')
      expect.soft(pick(a.shown(id), 'properties'), 'my value').toEqual({ properties: { k: 'A' } })
      for (const [i, value] of [deep.properties, { k: 'C', n: '3' }].entries()) {
        a.putInOverlay(v1, id, { ...v0, properties: value })
        await settleWrites()
        removeOf(kind, v1, id)
        await settleWrites()
        await projectAgain(`s6-${i + 2}`)
        expect.soft(pick(a.shown(id), 'properties'), `colleague ${i}`).toEqual({ properties: value })
      }
      await type(v1, id, { [g]: 'G typed' })
      expect.soft(pick(a.doc(v1, id), 'properties'), 'the document').toEqual({ properties: { k: 'C', n: '3' } })
    }, 60_000)

    // The two LIMIT cases below: a server read or render does not count as « seen »: it says nothing
    // about its own age, and a late one shows the same value.
    it.fails('LIMIT, worse than develop: written, folded; the server render of the open diagram SHOWS the first value (a colleague put it back); the entity then leaves the window\'s render: what was shown stays', async () => {
      const v1 = versionGraph()
      reads.fetchDiagramRender.mockResolvedValue(undefined)
      await boot(v1)
      const id = `${tag}-s7`
      const v0 = a.entity(id)
      await reseed(id, v0)
      await type(v1, id, { [f]: 'A' })
      removeOf(kind, v1, id)
      await settleWrites()
      reads.fetchDiagramRender.mockImplementation(async (d: string) => (d === `${tag}-s7-with`
        ? { projectionGeneration: 1, objects: kind === 'object' ? [clone(v0)] : [], connections: kind === 'connection' ? [clone(v0)] : [], groups: [] }
        : undefined))
      await projectAgain('s7-with')
      // A void run must not read as the expected failure.
      if (a.shown(id)?.[f] !== 'drawn') return
      await projectAgain('s7-without')
      expect.soft(a.shown(id)?.[f], 'shown').toBe('drawn')
      await type(v1, id, { [g]: 'G typed' })
      expect.soft(a.doc(v1, id)?.[f], 'the document').toBe('drawn')
    }, 60_000)

    it.fails('LIMIT, worse than develop: as the case above, by the app\'s own actions: the diagram that shows it is opened (setCurrentDiagram), the entity clicked, then another diagram opened, selected again from the page: the server\'s value is shown', async () => {
      const v1 = versionGraph()
      reads.fetchDiagramRender.mockResolvedValue(undefined)
      await boot(v1)
      const id = `${tag}-s8`
      const v0 = a.entity(id)
      await reseed(id, v0)
      await type(v1, id, { [f]: 'A' })
      removeOf(kind, v1, id)
      await settleWrites()
      reads.fetchDiagramRender.mockImplementation(async (d: string) => (d === `${tag}-s8-with`
        ? { projectionGeneration: 1, objects: kind === 'object' ? [clone(v0)] : [], connections: kind === 'connection' ? [clone(v0)] : [], groups: [] }
        : undefined))
      useModelStore.getState().setCurrentDiagram(`${tag}-s8-with`)
      await settleWrites()
      await settleWrites()
      // A void run must not read as the expected failure.
      if (a.shown(id)?.[f] !== 'drawn') return
      a.select(id)
      await settleWrites()
      useModelStore.getState().setCurrentDiagram(`${tag}-s8-without`)
      await settleWrites()
      await settleWrites()
      if (a.shown(id) !== undefined) return
      a.select(id)
      await a.seed(await a.lookup(id))
      await settleWrites()
      expect.soft(a.shown(id)?.[f], 'shown').toBe('drawn')
    }, 60_000)

    it('A written, folded, projected; a colleague\'s B arrives by a new write head while the window waits for a render, folded; the late projection is dropped; an edit elsewhere: the held copy is not written over B', async () => {
      const v1 = versionGraph()
      reads.fetchDiagramRender.mockResolvedValue(undefined)
      await boot(v1)
      const id = `${tag}-s10`
      const other = `${tag}-s10-bystander`
      const v0 = a.entity(id)
      await reseed(id, v0)
      await type(v1, id, { [f]: 'A' })
      removeOf(kind, v1, id)
      await settleWrites()
      await projectAgain('s10-first')
      serverAnswers.set(a.path(other), a.wrap(a.entity(other)))
      await a.seed(await a.lookup(other))
      useModelStore.setState({ selectedItems: [{ type: kind, id }, { type: kind, id: other }] } as any)
      await settleWrites()
      let gates: Array<() => void> = []
      reads.fetchDiagramRender.mockImplementation(() => new Promise((resolve) => { gates.push(() => resolve(undefined)) }))
      useModelStore.setState({ currentDiagramId: `${tag}-s10-slow` } as any)
      await vi.waitFor(() => expect(gates.length, 'void-run guard: slow asked').toBeGreaterThan(0), { timeout: 5_000 })
      await nextHead(v1, { [id]: { ...v0, [f]: 'B colleague' } })
      removeOf(kind, v1, id)
      await settleWrites()
      expect(a.shown(id)?.[f], 'void-run guard: the store never showed B').toBe('A')
      const slow = gates
      gates = []
      useModelStore.setState({ currentDiagramId: `${tag}-s10-fast` } as any)
      await settleWrites()
      for (const open of slow) open()
      await settleWrites()
      a.update(other, { [f]: 'other edited' })
      await vi.waitFor(() => expect(a.doc(v1, other)?.[f], 'void-run guard: the bystander written').toBe('other edited'), { timeout: 8_000 })
      await settleWrites()
      expect.soft(a.doc(v1, id)?.[f], 'the old value is not written').toBeUndefined()
      reads.fetchDiagramRender.mockResolvedValue(undefined)
      for (const open of gates) open()
      await settleWrites()
      await projectAgain('s10-last')
      expect.soft(a.shown(id)?.[f], 'shown').toBe('B colleague')
    }, 60_000)

    it.each(['peer-disconnected', 'peer'])('written, « %s », the colleague puts the first value back unseen, folded, projected, next edit: as develop, the first value', async (event) => {
      const v1 = versionGraph()
      reads.fetchDiagramRender.mockResolvedValue(undefined)
      await boot(v1)
      const id = `${tag}-s11-${event}`
      await reseed(id, a.entity(id))
      await type(v1, id, { [f]: 'A' })
      emit(event)
      removeOf(kind, v1, id)
      await settleWrites()
      await projectAgain('s11-other')
      expect.soft(a.shown(id)?.[f], 'shown').toBe('drawn')
      await type(v1, id, { [g]: 'G typed' })
      expect.soft(a.doc(v1, id)?.[f], 'the document').toBe('drawn')
    }, 60_000)

    it('written, folded, then the render of the open diagram holds it (a newer value): shown once, at the render\'s value', async () => {
      const v1 = versionGraph()
      reads.fetchDiagramRender.mockResolvedValue(undefined)
      await boot(v1)
      const id = `${tag}-s12`
      const v0 = a.entity(id)
      await reseed(id, v0)
      await type(v1, id, { [f]: 'A' })
      removeOf(kind, v1, id)
      await settleWrites()
      const newer = { ...v0, [f]: 'C newer' }
      reads.fetchDiagramRender.mockResolvedValue({ projectionGeneration: 1, objects: kind === 'object' ? [newer] : [], connections: kind === 'connection' ? [newer] : [], groups: [] })
      await projectAgain('s12-with')
      const all: any[] = kind === 'object' ? useModelStore.getState().objects : useModelStore.getState().connections
      expect(all.filter((e) => e.id === id).map((e) => e[f])).toEqual(['C newer'])
    }, 60_000)

    it('written, compacted, projected again, another field typed, a crash before the write; a colleague changed the written field meanwhile: the replay carries the typed field only', async () => {
      const v1 = versionGraph()
      reads.fetchDiagramRender.mockResolvedValue(undefined)
      await boot(v1)
      const bridge = await import('./bridge')
      const id = `${tag}-p5`
      const v0 = a.entity(id)
      await reseed(id, v0)
      await type(v1, id, { [f]: 'A' })
      expect(pendingEntityIntents.releaseSent(KEY, 'default/V1', () => true), 'void-run guard: confirmed').toBeGreaterThanOrEqual(1)
      removeOf(kind, v1, id)
      await settleWrites()
      await projectAgain('p5-other')
      bridge.__pauseWritesAsByHopForTest(true)
      a.update(id, { [g]: 'G unsent' })
      await settleWrites()
      const journaled = structuredClone(a.journaled(id))
      expect({ shown: journaled?.snapshot?.[f], base: journaled?.baseline?.[f], typed: journaled?.snapshot?.[g] }).toEqual({ shown: 'A', base: 'A', typed: 'G unsent' })
      await die(onDisk(id))
      const after = versionGraph()
      serverAnswers.clear()
      serverAnswers.set(a.path(id), a.wrap({ ...clone(v0), [f]: 'C colleague' }))
      await bootReplayPaused(kind, after, id)
      await a.seed(await a.lookup(id))
      bridge.__pauseWritesAsByHopForTest(false)
      expect(await replayWritten(after, id), 'the document').toBe('C colleague')
    }, 40_000)

    it('written, compacted, another value written, then the store takes back the very entity shown before (an undo): the undo is written', async () => {
      const v1 = versionGraph()
      await boot(v1)
      const id = `${tag}-p3`
      const v0 = a.entity(id)
      await reseed(id, v0)
      await type(v1, id, { [f]: 'A' })
      const shownBefore = a.shown(id)
      removeOf(kind, v1, id)
      await settleWrites()
      expect(a.shown(id), 'void-run guard: the compaction left the store alone').toBe(shownBefore)
      await type(v1, id, { [f]: 'B' })
      useModelStore.setState((kind === 'connection'
        ? { connections: useModelStore.getState().connections.map((c) => (c.id === id ? shownBefore : c)) }
        : { objects: useModelStore.getState().objects.map((o) => (o.id === id ? shownBefore : o)) }) as any)
      await vi.waitFor(() => expect(a.doc(v1, id)?.[f], 'the document').toBe('A'), { timeout: 5_000 })
    }, 40_000)

    it('written here and confirmed, compacted, seeded from a copy behind, then another field typed: the journal measures it from my value, not the copy\'s', async () => {
      const v1 = versionGraph()
      await boot(v1)
      const bridge = await import('./bridge')
      const id = `${tag}-z9`
      const v0 = a.entity(id)
      await reseed(id, v0)
      await type(v1, id, { [f]: 'A' })
      expect(pendingEntityIntents.releaseSent(KEY, 'default/V1', () => true), 'void-run guard: confirmed').toBeGreaterThanOrEqual(1)
      removeOf(kind, v1, id)
      await settleWrites()
      await reseed(id, v0)
      bridge.__pauseWritesAsByHopForTest(true)
      try {
        a.select(id)
        a.update(id, { [g]: 'G typed' })
        await settleWrites()
        const record = a.journaled(id)
        expect(record?.snapshot?.[g], 'void-run guard: journaled').toBe('G typed')
        expect((record?.carryBaseline ?? record?.baseline)?.[f]).toBe('A')
      } finally { bridge.__pauseWritesAsByHopForTest(false) }
    }, 40_000)
  })

  it('an object moved and resized several times and reparented, compacted, seeded from a copy mid-way with another edit pending: position, size and parent stay', async () => {
    const a = adapter('object')
    const v1 = versionGraph()
    await boot(v1)
    const bridge = await import('./bridge')
    const id = 'o-q13'
    const v0 = a.entity(id, { parentId: 'p0' })
    serverAnswers.set(a.path(id), a.wrap(clone(v0)))
    await a.seed(await a.lookup(id))
    for (const x of [10, 20, 30]) {
      a.select(id)
      a.update(id, { position: { x, y: 0 }, size: { width: 200 + x, height: 100 }, parentId: `p${x}` })
      await vi.waitFor(() => expect(a.doc(v1, id)?.position?.x, 'void-run guard').toBe(x), { timeout: 5_000 })
      await settleWrites()
    }
    removeOf('object', v1, id)
    await settleWrites()
    bridge.__pauseWritesAsByHopForTest(true)
    try {
      a.select(id)
      a.update(id, { name: 'N' })
      await settleWrites()
      a.drop(id)
      await settleWrites()
      serverAnswers.set(a.path(id), a.wrap({ ...clone(v0), position: { x: 10, y: 0 }, size: { width: 210, height: 100 }, parentId: 'p10' }))
      await a.seed(await a.lookup(id))
    } finally { bridge.__pauseWritesAsByHopForTest(false) }
    await editAnotherOf('object', v1, 'o-q13-other')
    await vi.waitFor(() => expect(a.doc(v1, id)?.name).toBe('N'), { timeout: 5_000 })
    const d = clone(a.doc(v1, id))
    expect({ position: d.position, size: d.size, parentId: d.parentId }).toEqual({ position: { x: 30, y: 0 }, size: { width: 230, height: 100 }, parentId: 'p30' })
  }, 40_000)
})
