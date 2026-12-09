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
 * the concurrent-creation fix, the independent review's probes of the first version
 * of the fix, each red on it and green since, kept as regression tests:
 * a journaled rename/delete replayed after a crash, a removal owed to a
 * second, unresolved shard, the active meta re-mirrored from its
 * DiagramDoc outside boot-from-server (I1). Plus the fields the first round
 * left unpinned (I2, m1) and the session reset (m4).
 *
 * Same fixture as bridgeOrdinaryConcurrentCreate.test.ts, plus a crash and
 * restart helper that keeps the Automerge docs and the kv journal.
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

async function settleWrites(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 300))
  await settle()
  await new Promise((resolve) => setTimeout(resolve, 100))
  await settle()
}

const metaOf = (id: string, name = id) => ({ id, name, type: 'container', docUrl: '', objectIds: [], connectionIds: [], groupIds: [] })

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
  return { root, meta, registryBase }
}
type Fixture = ReturnType<typeof fixture>

function wire(f: Fixture) {
  vi.spyOn(repoModule, 'getRootHandle').mockResolvedValue(f.root as any)
  vi.spyOn(repoModule, 'findModelMetaHandle').mockResolvedValue(f.meta as any)
  vi.spyOn(repoModule, 'getRegistryShardHandles').mockResolvedValue([f.registryBase] as any)
  vi.spyOn(repoModule, 'getModelShardHandles').mockResolvedValue([] as any)
}

const registryIds = (shard: { doc: () => RegistryShard | undefined }) => Object.keys(shard.doc()?.diagrams ?? {}).sort()

function journaled(): Array<{ kind: string; id: string; op: string }> {
  const out: Array<{ kind: string; id: string; op: string }> = []
  for (const [key, value] of kv) {
    if (!key.includes('entity-intents') || !Array.isArray(value)) continue
    for (const intent of value) {
      if ((intent as { sent?: unknown }).sent !== undefined) continue
      out.push(intent as { kind: string; id: string; op: string })
    }
  }
  return out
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

/** One workspace per test: the entity-intent journal's in-memory copy outlives
 * stopBridge + kv.clear(), so a shared key replays one test's intents into the
 * next (a test artefact, not a finding). */
let landscapeCounter = 0
let landscape = 'ordinary-review-0'

describe('the concurrent-creation fix review probes', () => {
  beforeEach(async () => {
    landscape = `ordinary-review-${++landscapeCounter}`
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

  async function boot(f: Fixture, bfs: boolean, antiVoid = true) {
    if (bfs) localStorage.setItem('maplespire:bootFromServer', 'true')
    else localStorage.removeItem('maplespire:bootFromServer')
    wire(f)
    const { startBridge, isRegistrySummaryOnlyActive, isBootFromServerActive } = await import('./bridge')
    await startBridge({ landscapeId: landscape, versionId: 'current' })
    expect(isBootFromServerActive()).toBe(bfs)
    expect(isRegistrySummaryOnlyActive()).toBe(false)
    useModelStore.getState().setCurrentDiagram('dg-open')
    await settleWrites()
    if (antiVoid) expect(registryIds(f.registryBase)).toEqual(['dg-open', 'dg-other'])
  }

  /** Crash inside the write debounce: the pending pass is cancelled, the docs
   * and the kv journal survive, and a new session boots on them. */
  /** A crash that loses the in-memory registry write: stopBridge's lifecycle
   * flush DOES write the registry shard, so the reboot is pointed at a copy of
   * the shard as it was before the edit (what IndexedDB held when the tab
   * died). The ModelMeta, the DiagramDocs and the kv journal survive. */
  async function crashAndReboot(f: Fixture, bfs: boolean, registryBeforeCrash: Record<string, unknown>) {
    const { stopBridge, __resetBootCachedRootFallbackForTest } = await import('./bridge')
    stopBridge()
    __resetBootCachedRootFallbackForTest()
    resetStore()
    const registryBase = repo.create<RegistryShard>({ diagrams: {} } as RegistryShard)
    registryBase.change((shard: any) => {
      for (const [id, meta] of Object.entries(registryBeforeCrash)) shard.diagrams[id] = meta
    })
    const root = repo.create<RootDoc>({
      modelUrl: '', modelMetaUrl: f.meta.url, shardUrls: [registryBase.url],
    } as unknown as RootDoc)
    ;(f as any).registryBase = registryBase
    ;(f as any).root = root
    await boot(f, bfs, false)
    await settleWrites()
    await settleWrites()
  }

  const snapshotRegistry = (f: Fixture) => JSON.parse(JSON.stringify(f.registryBase.doc()?.diagrams ?? {}))

  it('[bfs] a rename journaled before a crash reaches the registry after the reboot', async () => {
    const f = fixture()
    await boot(f, true)
    const before = snapshotRegistry(f)
    useModelStore.getState().updateDiagram('dg-other', { name: 'renamed before crash' })
    await settle()
    // Anti-void: the registry has not been written, the journal has.
    expect(f.registryBase.doc()?.diagrams['dg-other']?.name).toBe('dg-other')
    expect(journaled().some((i) => i.kind === 'diagram' && i.id === 'dg-other')).toBe(true)
    await crashAndReboot(f, true, before)
    await settleWrites()
    expect(useModelStore.getState().diagrams.find((d) => d.id === 'dg-other')?.name).toBe('renamed before crash')
    expect(f.registryBase.doc()?.diagrams['dg-other']?.name).toBe('renamed before crash')
  })

  it('[bfs] a delete journaled before a crash leaves the registry after the reboot', async () => {
    const f = fixture()
    await boot(f, true)
    const before = snapshotRegistry(f)
    useModelStore.getState().deleteDiagram('dg-other')
    await settle()
    expect(registryIds(f.registryBase)).toEqual(['dg-open', 'dg-other'])
    expect(journaled().some((i) => i.kind === 'diagram' && i.id === 'dg-other' && i.op === 'delete')).toBe(true)
    await crashAndReboot(f, true, before)
    expect(useModelStore.getState().diagrams.map((d) => d.id)).not.toContain('dg-other')
    expect(registryIds(f.registryBase)).toEqual(['dg-open'])
  })

  it('[bfs] an id listed by TWO shards, one unresolved at the delete: the removal stays owed for the second shard', async () => {
    localStorage.setItem('maplespire:bootFromServer', 'true')
    const f = fixture()
    f.registryBase.change((shard: any) => { shard.diagrams['dg-third'] = metaOf('dg-third') })
    // dg-other is listed by both shards (a rehome in flight / a concurrent
    // placement by two writers into different shards).
    const second = repo.create<RegistryShard>({ diagrams: { 'dg-other': metaOf('dg-other') } } as unknown as RegistryShard)
    let loaded = true
    const realDoc = second.doc.bind(second)
    second.doc = (() => (loaded ? realDoc() : undefined)) as typeof second.doc
    f.root.change((root: any) => { root.shardUrls.push(second.url) })
    wire(f)
    vi.spyOn(repoModule, 'getRegistryShardHandles').mockResolvedValue([f.registryBase, second] as any)
    const { startBridge } = await import('./bridge')
    await startBridge({ landscapeId: landscape, versionId: 'current' })
    useModelStore.getState().setCurrentDiagram('dg-open')
    await settleWrites()
    expect([...new Set(useModelStore.getState().diagrams.map((d) => d.id))].sort()).toEqual(['dg-open', 'dg-other', 'dg-third'])

    loaded = false
    useModelStore.getState().deleteDiagram('dg-other')
    await settleWrites()
    await settleWrites()
    // The resolved shard expressed it; the unresolved one could not.
    expect(registryIds(f.registryBase)).toEqual(['dg-open', 'dg-third'])
    expect(Object.keys(realDoc()?.diagrams ?? {})).toContain('dg-other')

    loaded = true
    useModelStore.getState().setCurrentDiagram('dg-third')
    await settleWrites()
    useModelStore.setState({ objects: [{ id: 'obj-z', name: 'Later', type: 'system', description: '', tags: [] } as any] })
    await settleWrites()
    await settleWrites()
    const inRegistry = Object.keys(realDoc()?.diagrams ?? {})
    // Reload: a fresh session on the same documents.
    const { stopBridge, __resetBootCachedRootFallbackForTest } = await import('./bridge')
    stopBridge()
    __resetBootCachedRootFallbackForTest()
    resetStore()
    await startBridge({ landscapeId: landscape, versionId: 'current' })
    useModelStore.getState().setCurrentDiagram('dg-open')
    await settleWrites()
    const afterReload = useModelStore.getState().diagrams.map((d) => d.id)
    expect(afterReload).not.toContain('dg-other')
    expect(inRegistry).not.toContain('dg-other')
  })

  // Every meta field, both directions, under boot-from-server.
  it('[bfs] a colleague\'s type, parentObjectId removal and active composition are kept by this client\'s pass', async () => {
    const f = fixture()
    f.registryBase.change((shard: any) => { shard.diagrams['dg-other'].parentObjectId = 'p-1' })
    await boot(f, true)
    expect(useModelStore.getState().diagrams.find((d) => d.id === 'dg-other')?.parentObjectId).toBe('p-1')
    // Marie: dg-other becomes a component diagram with no parent; dg-open
    // (open here) gains an object. This store learns none of it.
    // (Her object lands in dg-open's DiagramDoc AND its meta, as her own
    // pass writes both.)
    const { getActiveDiagramHandle } = await import('./bridge')
    const activeDoc = getActiveDiagramHandle()
    expect(activeDoc).not.toBeNull()
    f.registryBase.change((shard: any) => {
      shard.diagrams['dg-other'].type = 'component'
      delete shard.diagrams['dg-other'].parentObjectId
      shard.diagrams['dg-open'].objectIds.push('o-marie')
    })
    activeDoc!.change((doc: any) => { doc.objectIds.push('o-marie') })
    await settle()
    expect(useModelStore.getState().diagrams.find((d) => d.id === 'dg-open')?.objectIds).toEqual([])

    useModelStore.getState().updateDiagram('dg-open', { name: 'Paul renamed' })
    await settleWrites()

    const other = f.registryBase.doc()?.diagrams['dg-other'] as any
    expect(f.registryBase.doc()?.diagrams['dg-open']?.name).toBe('Paul renamed')
    expect(other.type).toBe('component')
    expect(other.parentObjectId).toBeUndefined()
    expect([...(f.registryBase.doc()?.diagrams['dg-open']?.objectIds ?? [])]).toEqual(['o-marie'])
  })

  it('[bfs] this client\'s own type, parent and active composition edits are written', async () => {
    const f = fixture()
    await boot(f, true)
    useModelStore.getState().updateDiagram('dg-open', { objectIds: ['o-paul'], groupIds: ['g-paul'] } as any)
    useModelStore.getState().updateDiagram('dg-other', { type: 'component', parentObjectId: 'p-paul' } as any)
    await settleWrites()
    const open = f.registryBase.doc()?.diagrams['dg-open'] as any
    const other = f.registryBase.doc()?.diagrams['dg-other'] as any
    expect([...open.objectIds]).toEqual(['o-paul'])
    expect([...open.groupIds]).toEqual(['g-paul'])
    expect(other.type).toBe('component')
    expect(other.parentObjectId).toBe('p-paul')
  })

  it('stopBridge forgets what the session owed', async () => {
    const f = fixture()
    await boot(f, true)
    const { __localDiagramEditsSizeForTest, stopBridge } = await import('./bridge')
    // A removal that cannot settle while a shard is unresolved stays owed…
    const realDoc = f.registryBase.doc.bind(f.registryBase)
    f.registryBase.doc = (() => undefined) as typeof f.registryBase.doc
    useModelStore.getState().deleteDiagram('dg-other')
    await settleWrites()
    expect(__localDiagramEditsSizeForTest()).toBeGreaterThan(0)
    f.registryBase.doc = realDoc
    // …until the session ends.
    stopBridge()
    expect(__localDiagramEditsSizeForTest()).toBe(0)
  })

  it('[bfs] an owed field is settled once written: a colleague\'s LATER rename is not written back over', async () => {
    const f = fixture()
    await boot(f, true)
    useModelStore.getState().updateDiagram('dg-other', { name: 'Paul named it' })
    await settleWrites()
    expect(f.registryBase.doc()?.diagrams['dg-other']?.name).toBe('Paul named it')
    // A no-op edit of the same value (the pre-diff finds the entry equal).
    useModelStore.getState().updateDiagram('dg-open', { name: 'dg-open' })
    f.registryBase.change((shard: any) => { shard.diagrams['dg-open'].name = 'dg-open' })
    await settleWrites()
    // Marie renames both afterwards.
    f.registryBase.change((shard: any) => {
      shard.diagrams['dg-other'].name = 'Marie renamed later'
      shard.diagrams['dg-open'].name = 'Marie renamed open'
    })
    await settle()
    useModelStore.getState().updateDiagram('dg-open', { objectIds: ['o-paul'] } as any)
    await settleWrites()
    expect([...(f.registryBase.doc()?.diagrams['dg-open']?.objectIds ?? [])]).toEqual(['o-paul'])
    expect(f.registryBase.doc()?.diagrams['dg-other']?.name).toBe('Marie renamed later')
    expect(f.registryBase.doc()?.diagrams['dg-open']?.name).toBe('Marie renamed open')
  })

  it('[bfs] an owed field the shard already holds (pre-diff equal) is settled too', async () => {
    const f = fixture()
    await boot(f, true)
    // Marie names dg-other 'Same'; Paul, not seeing it, types the same name.
    f.registryBase.change((shard: any) => { shard.diagrams['dg-other'].name = 'Same' })
    await settle()
    useModelStore.getState().updateDiagram('dg-other', { name: 'Same' })
    await settleWrites()
    // Marie renames it again; Paul's next pass must not write 'Same' back.
    f.registryBase.change((shard: any) => { shard.diagrams['dg-other'].name = 'Marie again' })
    await settle()
    useModelStore.getState().updateDiagram('dg-open', { name: 'Paul renamed' })
    await settleWrites()
    expect(f.registryBase.doc()?.diagrams['dg-open']?.name).toBe('Paul renamed')
    expect(f.registryBase.doc()?.diagrams['dg-other']?.name).toBe('Marie again')
  })

  // A colleague's object added to the diagram open
  // here — her pass writes its DiagramDoc and its meta — survives this
  // client's passes in BOTH carriers (before the fix step 3 wiped it from the
  // DiagramDoc on the first pass).
  it('[bfs] a colleague\'s object added to the diagram open here survives two of this client\'s passes, in the DiagramDoc and the meta', async () => {
    const f = fixture()
    await boot(f, true)
    const { getActiveDiagramHandle } = await import('./bridge')
    const activeDoc = getActiveDiagramHandle()
    expect(activeDoc).not.toBeNull()
    f.registryBase.change((shard: any) => { shard.diagrams['dg-open'].objectIds.push('o-marie') })
    activeDoc!.change((doc: any) => { doc.objectIds.push('o-marie') })
    await settle()
    expect(useModelStore.getState().diagrams.find((d) => d.id === 'dg-open')?.objectIds).toEqual([])
    const carriers = () => ({
      doc: [...((activeDoc!.doc() as any)?.objectIds ?? [])],
      meta: [...(f.registryBase.doc()?.diagrams['dg-open']?.objectIds ?? [])],
      name: (activeDoc!.doc() as any)?.name,
    })
    useModelStore.getState().updateDiagram('dg-open', { name: 'Paul 1' })
    await settleWrites()
    expect(carriers()).toEqual({ doc: ['o-marie'], meta: ['o-marie'], name: 'Paul 1' })
    useModelStore.getState().updateDiagram('dg-open', { name: 'Paul 2' })
    await settleWrites()
    expect(carriers()).toEqual({ doc: ['o-marie'], meta: ['o-marie'], name: 'Paul 2' })
    // And this client's own composition edit still reaches both.
    useModelStore.getState().updateDiagram('dg-open', { objectIds: ['o-marie', 'o-paul'] } as any)
    await settleWrites()
    expect(carriers()).toEqual({ doc: ['o-marie', 'o-paul'], meta: ['o-marie', 'o-paul'], name: 'Paul 2' })
  })

  it('[bfs] a colleague\'s rename of the diagram open here is not written back over by this client\'s pass', async () => {
    const f = fixture()
    await boot(f, true)
    const { getActiveDiagramHandle } = await import('./bridge')
    const activeDoc = getActiveDiagramHandle()
    // Her pass writes the meta and the DiagramDoc.
    f.registryBase.change((shard: any) => { shard.diagrams['dg-open'].name = 'Marie renamed the open one' })
    activeDoc!.change((doc: any) => { doc.name = 'Marie renamed the open one' })
    await settle()
    useModelStore.getState().updateDiagram('dg-other', { name: 'unrelated' })
    useModelStore.getState().updateDiagram('dg-open', { objectIds: ['o-paul'] } as any)
    await settleWrites()
    expect((activeDoc!.doc() as any)?.name).toBe('Marie renamed the open one')
    expect([...((activeDoc!.doc() as any)?.objectIds ?? [])]).toEqual(['o-paul'])
  })

  // A rename (or a parent) set while a
  // diagram was CLOSED reaches its DiagramDoc once it is opened and edited —
  // the meta is the authority for the scalars.
  for (const field of ['name', 'parentObjectId'] as const) {
    it(`[bfs] a ${field} set while the diagram was closed reaches its DiagramDoc once it is opened and edited`, async () => {
      const f = fixture()
      await boot(f, true)
      const { getActiveDiagramHandle } = await import('./bridge')
      useModelStore.getState().setCurrentDiagram('dg-other')
      await settleWrites()
      const otherHandle = getActiveDiagramHandle()
      expect(otherHandle).not.toBeNull()
      useModelStore.getState().setCurrentDiagram('dg-open')
      await settleWrites()
      const value = field === 'name' ? 'renamed closed' : 'p-closed'
      useModelStore.getState().updateDiagram('dg-other', { [field]: value } as any)
      await settleWrites()
      expect((f.registryBase.doc()?.diagrams['dg-other'] as any)?.[field]).toBe(value)
      useModelStore.getState().setCurrentDiagram('dg-other')
      await settleWrites()
      expect(getActiveDiagramHandle()?.url).toBe(otherHandle!.url)
      useModelStore.getState().updateDiagram('dg-other', { objectIds: ['o-1'] } as any)
      await settleWrites()
      const doc = otherHandle!.doc() as any
      expect([...(doc?.objectIds ?? [])]).toEqual(['o-1'])
      expect(doc?.[field]).toBe(value)
    })
  }

  // A document that never attaches
  // does not keep the store's scalar written over a colleague's later edit.
  it('[bfs] an owed field of an open diagram whose doc never attaches is not written over a colleague\'s later rename', async () => {
    const f = fixture()
    await boot(f, true)
    const { getActiveDiagramHandle } = await import('./bridge')
    vi.spyOn(repoModule, 'findDiagramHandle').mockImplementation(() => new Promise(() => {}))
    useModelStore.getState().setCurrentDiagram('dg-other')
    await settleWrites()
    expect(getActiveDiagramHandle()).toBeNull()
    useModelStore.getState().updateDiagram('dg-other', { name: 'Paul name' })
    await settleWrites()
    expect(f.registryBase.doc()?.diagrams['dg-other']?.name).toBe('Paul name')
    f.registryBase.change((shard: any) => { shard.diagrams['dg-other'].name = 'Marie name' })
    await settle()
    useModelStore.getState().updateDiagram('dg-open', { name: 'Paul open' })
    await settleWrites()
    expect(f.registryBase.doc()?.diagrams['dg-open']?.name).toBe('Paul open')
    expect(f.registryBase.doc()?.diagrams['dg-other']?.name).toBe('Marie name')
  })

  // A re-creation placed in a shard OTHER than the
  // one the removal was expressed in survives too.
  for (const bfs of [true, false]) {
    it(`[${bfs ? 'bfs' : 'classic'}] a re-creation placed in a DIFFERENT shard than the one the removal was expressed in survives`, async () => {
      if (bfs) localStorage.setItem('maplespire:bootFromServer', 'true')
      else localStorage.removeItem('maplespire:bootFromServer')
      const f = fixture()
      const second = repo.create<RegistryShard>({ diagrams: { 'dg-x': metaOf('dg-x') } } as unknown as RegistryShard)
      const third = repo.create<RegistryShard>({ diagrams: { 'dg-y': metaOf('dg-y') } } as unknown as RegistryShard)
      let loaded = true
      const realDoc = second.doc.bind(second)
      second.doc = (() => (loaded ? realDoc() : undefined)) as typeof second.doc
      f.root.change((root: any) => { root.shardUrls.push(second.url); root.shardUrls.push(third.url) })
      wire(f)
      vi.spyOn(repoModule, 'getRegistryShardHandles').mockResolvedValue([f.registryBase, second, third] as any)
      const { startBridge } = await import('./bridge')
      await startBridge({ landscapeId: landscape, versionId: 'current' })
      useModelStore.getState().setCurrentDiagram('dg-open')
      await settleWrites()
      expect(registryIds(f.registryBase)).toEqual(['dg-open', 'dg-other'])
      loaded = false
      useModelStore.getState().deleteDiagram('dg-other')
      await settleWrites()
      await settleWrites()
      expect(registryIds(f.registryBase)).toEqual(['dg-open'])
      third.change((shard: any) => { shard.diagrams['dg-other'] = metaOf('dg-other', 'Marie re-created') })
      await settle()
      useModelStore.getState().updateDiagram('dg-open', { name: 'Paul renamed' })
      await settleWrites()
      await settleWrites()
      expect(f.registryBase.doc()?.diagrams['dg-open']?.name).toBe('Paul renamed')
      expect(registryIds(third)).toEqual(['dg-other', 'dg-y'])
    })
  }

  // The active meta re-mirrors the composition its DiagramDoc holds
  // after a partial persist — from the store outside boot-from-server, from the
  // attached DiagramDoc under it.
  for (const bfs of [true, false]) {
    it(`[${bfs ? 'bfs' : 'classic'}] the active diagram's meta re-mirrors a composition its DiagramDoc holds but a lost shard write did not`, async () => {
      const f = fixture()
      await boot(f, bfs, false)
      // Warm-up: the first passes publish dg-open's DiagramDoc.
      useModelStore.getState().updateDiagram('dg-other', { name: 'warm-up' })
      await settleWrites()
      await settleWrites()
      expect(f.registryBase.doc()?.diagrams['dg-open']?.docUrl).toBeTruthy()
      const before = snapshotRegistry(f)
      useModelStore.getState().updateDiagram('dg-open', { objectIds: ['o-1'] } as any)
      await settleWrites()
      expect([...(f.registryBase.doc()?.diagrams['dg-open']?.objectIds ?? [])]).toEqual(['o-1'])
      // The tab dies with only the DiagramDoc's save on disk.
      await crashAndReboot(f, bfs, before)
      useModelStore.getState().setCurrentDiagram('dg-open')
      await settleWrites()
      // An unrelated full write pass (the reboot's own passes may already
      // have repaired it; the meta must hold it after this one either way).
      useModelStore.getState().updateDiagram('dg-other', { name: 'other renamed' })
      await settleWrites()
      expect([...(f.registryBase.doc()?.diagrams['dg-open']?.objectIds ?? [])]).toEqual(['o-1'])
    })
  }

  // An owed removal ends when a colleague re-creates the id
  // in a shard this session already removed it from (a newer edit
  // re-creates a deleted diagram), even while another shard is unresolved.
  for (const bfs of [true, false]) {
    for (const unresolvedSecond of [true, false]) {
      it(`[${bfs ? 'bfs' : 'classic'}${unresolvedSecond ? ', a second shard unresolved' : ', registry complete'}] a colleague's re-creation after this client's delete survives the next pass`, async () => {
        if (bfs) localStorage.setItem('maplespire:bootFromServer', 'true')
        else localStorage.removeItem('maplespire:bootFromServer')
        const f = fixture()
        const second = repo.create<RegistryShard>({ diagrams: { 'dg-x': metaOf('dg-x') } } as unknown as RegistryShard)
        let loaded = true
        const realDoc = second.doc.bind(second)
        second.doc = (() => (loaded ? realDoc() : undefined)) as typeof second.doc
        f.root.change((root: any) => { root.shardUrls.push(second.url) })
        wire(f)
        vi.spyOn(repoModule, 'getRegistryShardHandles').mockResolvedValue([f.registryBase, second] as any)
        const { startBridge } = await import('./bridge')
        await startBridge({ landscapeId: landscape, versionId: 'current' })
        useModelStore.getState().setCurrentDiagram('dg-open')
        await settleWrites()
        expect(registryIds(f.registryBase)).toEqual(['dg-open', 'dg-other'])

        if (unresolvedSecond) loaded = false
        useModelStore.getState().deleteDiagram('dg-other')
        await settleWrites()
        await settleWrites()
        expect(registryIds(f.registryBase)).toEqual(['dg-open'])

        f.registryBase.change((shard: any) => { shard.diagrams['dg-other'] = metaOf('dg-other', 'Marie re-created') })
        await settle()
        useModelStore.getState().updateDiagram('dg-open', { name: 'Paul renamed' })
        await settleWrites()
        await settleWrites()
        expect(f.registryBase.doc()?.diagrams['dg-open']?.name).toBe('Paul renamed')
        expect(registryIds(f.registryBase)).toEqual(['dg-open', 'dg-other'])
      })
    }
  }
})
