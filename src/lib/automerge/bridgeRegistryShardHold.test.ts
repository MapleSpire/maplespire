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
 * A REGISTRY shard created by this browser (overflow, or a summary
 * workspace's write head) is not pointed at by the root until the server has
 * acknowledged it — when its id is minted. A root naming a shard the server
 * never received breaks every other client's registry boot and makes the GC
 * census incomplete (server/src/gc.ts).
 *
 * Driven through the REAL bridge (bridgeModelShardOverflow.test.ts's pattern):
 * store action → flushWrite → findOrCreateShardForNew / findOrCreateSummaryWriteShard
 * → publishNewRegistryShard → durability round → root. The server is the
 * spied `acknowledgeDurableDocumentHeads`: it answers `durable` only for
 * documents the test has put in `serverHolds`.
 */

// @vitest-environment jsdom

/* eslint-disable @typescript-eslint/no-explicit-any */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DocHandle, DocumentId } from '@automerge/automerge-repo'
import * as repoModule from './repo'
import * as durableSyncModule from './durableSync'
import * as handleRetryModule from './handleRetry'
import { DEFAULT_WORKSPACE_REF } from './workspace'
import { DEFERRED_REFERENCES_KEY } from './deferredReferences'
import { OVERLAY_WRITE_HEAD_VERSION } from './overlayWriteHead'
import { useModelStore } from '../../stores/modelStore'
import { useAutomergeStatus } from '../../stores/automergeStatusStore'
import type { KvStore } from '../modelQuery/kvStore'
import type { ModelMeta, RegistryShard, RootDoc } from './types'

// One diagram fills a registry shard, so the second overflows. Read at import
// by shardSizes.ts, which every test below reaches dynamically, after this line.
vi.stubEnv('VITE_SHARD_SIZE', '1')

vi.mock('../modelQuery/kvStore', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../modelQuery/kvStore')>()
  let store = actual.createMemoryKvStore()
  return {
    ...actual,
    workspaceKvStore: () => store,
    __resetMemoryStore: () => { store = actual.createMemoryKvStore() },
    __memoryStore: () => store,
  }
})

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

async function memoryStore(): Promise<KvStore> {
  return ((await import('../modelQuery/kvStore')) as any).__memoryStore()
}

function objectEntity(id: string) {
  return {
    id, type: 'container', name: `Container ${id}`,
    position: { x: 0, y: 0 }, size: { width: 200, height: 100 },
    tagAssignments: {}, tagOrder: [], properties: {},
    scope: 'internal', status: 'live',
  }
}

function diagramMeta(id: string, docUrl: string) {
  return { id, name: `Diagram ${id}`, type: 'container', docUrl, objectIds: ['o1'], connectionIds: [], groupIds: [] }
}

/** A sharded classic workspace whose ONE registry shard is full (SHARD_SIZE=1). */
function workspace() {
  const repo = repoModule.repo
  const d1 = repo.create<any>({
    name: 'Diagram d1', type: 'container', objectIds: ['o1'], connectionIds: [], groupIds: [],
    layouts: {}, comments: {}, flows: {}, checkpoints: [],
  })
  const shard = repo.create<any>({ diagrams: { d1: diagramMeta('d1', d1.url) } })
  const objectShard = repo.create<any>({ objects: { o1: objectEntity('o1') } })
  const connectionShard = repo.create<any>({ connections: {} })
  const modelMeta = repo.create<any>({
    objectShardUrls: [objectShard.url],
    connectionShardUrls: [connectionShard.url],
    groups: {}, domains: {}, tagSnapshots: {}, decisionRecords: {},
  })
  const root = repo.create<any>({ shardUrls: [shard.url], modelMetaUrl: modelMeta.url })
  return { root, shard, objectShard, connectionShard, modelMeta, d1 }
}

type Workspace = ReturnType<typeof workspace>
const read = (handle: { doc(): unknown }) => handle.doc() as any

/** Documents the fake server holds; everything else is answered not durable. */
let serverHolds: Set<string>
let createdRegistryShards: DocHandle<any>[]
let minted: boolean
/** Registry shards a "previous session" of this browser created. */
let heldInBrowser: DocHandle<any>[]
let heldFindDelayMs: number
let heldFindsInFlight: number
let heldFindsMaxInFlight: number

async function boot(ws: Workspace, heldModelShards: DocHandle<any>[] = []): Promise<void> {
  wire(ws, heldModelShards)
  const { startBridge } = await import('./bridge')
  await startBridge(DEFAULT_WORKSPACE_REF)
  // Guard against a void run: a sharded RESIDENT boot with d1 projected.
  expect(useAutomergeStatus.getState().status, String(useAutomergeStatus.getState().error)).not.toBe('error')
  expect(useModelStore.getState().currentDiagramId).toBe('d1')
}

function wire(ws: Workspace, heldModelShards: DocHandle<any>[] = []): void {
  vi.spyOn(repoModule, 'getRootHandle').mockResolvedValue(ws.root as any)
  vi.spyOn(repoModule, 'getRegistryShardHandles').mockResolvedValue([ws.shard] as any)
  vi.spyOn(repoModule, 'findModelMetaHandle').mockResolvedValue(ws.modelMeta as any)
  vi.spyOn(repoModule, 'getModelShardHandles').mockImplementation(async (urls: readonly string[]) =>
    urls.map((url) => {
      const handle = [ws.objectShard, ws.connectionShard].find((h) => h.url === url)
      if (!handle) throw new Error(`unexpected model shard url ${url}`)
      return handle
    }) as any)
  vi.spyOn(repoModule, 'findHeldModelShardHandle').mockImplementation(async (url: string) => {
    const handle = heldModelShards.find((h) => h.url === url)
    if (!handle) throw new Error(`held model shard ${url} is not in this browser`)
    return handle as any
  })
  vi.spyOn(repoModule, 'findDiagramHandle').mockImplementation(async (url: string) => {
    if (url === ws.d1.url) return ws.d1 as any
    return repoModule.repo.find<any>(url as any) as any
  })
  vi.spyOn(repoModule, 'cachedRootUrlFor').mockReturnValue(null)
  vi.spyOn(repoModule, 'lastAttemptedRootUrlFor').mockReturnValue(null)
}

function addDiagram(): string {
  return useModelStore.getState().addDiagram({
    name: 'Overflow', type: 'container', objectIds: [], connectionIds: [], groupIds: [],
  } as any)
}

const POLL = { timeout: 5_000, interval: 20 }
/** The bridge's persisted durable ledger (`DURABLE_HEAD_LEDGER_KEY`). */
const DURABLE_LEDGER_KEY = 'pending-durable-heads:v1'

/** True once an acknowledgement round has sent this document to the server. */
function askedAbout(documentId: string): boolean {
  return vi.mocked(durableSyncModule.acknowledgeDurableDocumentHeads).mock.calls
    .some(([documents]) => documents.some((d) => d.documentId === documentId))
}

function storeDiagramIds(): string[] {
  return useModelStore.getState().diagrams.map((d) => d.id).sort()
}

describe('a new registry shard is pointed at by the root only after the server holds it', () => {
  beforeEach(async () => {
    const { __resetBootCachedRootFallbackForTest } = await import('./bridge')
    __resetBootCachedRootFallbackForTest()
    ;((await import('../modelQuery/kvStore')) as any).__resetMemoryStore()
    useModelStore.setState({
      objects: [], connections: [], groups: [], domains: [], tags: [], diagrams: [],
      comments: [], flows: [], decisionRecords: [], currentDiagramId: null,
      pendingDeletedObjectIds: [], pendingDeletedConnectionIds: [],
      pendingDeletedGroupIds: [], pendingDeletedDiagramIds: [], deletedDiagramIds: [],
    } as any)
    useAutomergeStatus.setState({
      status: 'connecting', ready: false, visualReady: false, editReady: false,
      projectedWorkspace: null, error: null, bootFallbackActive: false,
    })
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    vi.spyOn(repoModule, 'routeWorkspaceNetwork').mockResolvedValue(undefined)
    serverHolds = new Set()
    createdRegistryShards = []
    heldInBrowser = []
    heldFindDelayMs = 0
    heldFindsInFlight = 0
    heldFindsMaxInFlight = 0
    minted = true
    const createRegistryShard = repoModule.createRegistryShardHandle
    vi.spyOn(repoModule, 'createRegistryShardHandle').mockImplementation((initial) => {
      const handle = createRegistryShard(initial)
      createdRegistryShards.push(handle)
      return handle
    })
    vi.spyOn(repoModule, 'findHeldRegistryShardHandle').mockImplementation(async (url: string) => {
      heldFindsInFlight += 1
      heldFindsMaxInFlight = Math.max(heldFindsMaxInFlight, heldFindsInFlight)
      try {
        if (heldFindDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, heldFindDelayMs))
        const handle = heldInBrowser.find((h) => h.url === url)
        if (!handle) throw new Error(`held registry shard ${url} is not in this browser`)
        return handle as any
      } finally {
        heldFindsInFlight -= 1
      }
    })
    // The repo names these test shards with random ids; the spy decides which
    // count as minted (the real format check is pinned in repoMintedIdFormat.test.ts).
    vi.spyOn(repoModule, 'isMintedDocumentId').mockImplementation(
      (id: DocumentId) => minted && createdRegistryShards.some((h) => h.documentId === id),
    )
    vi.spyOn(durableSyncModule, 'acknowledgeDurableDocumentHeads').mockImplementation(async (documents) =>
      documents.map(({ documentId }) => ({ documentId, durable: serverHolds.has(documentId) })))
  })

  afterEach(async () => {
    const { stopBridge } = await import('./bridge')
    stopBridge()
    vi.restoreAllMocks()
  })

  it('the server-owned registry defect (a): a diagram created OFFLINE on an ordinary workspace promoted meanwhile reaches an inbox after the summary reload', async () => {
    // Session 1, CLASSIC, offline: the creation lands in a classic registry
    // shard the server never receives (and, once promoted, would fence).
    const ws = workspace()
    await boot(ws)
    const id = addDiagram()
    await expect.poll(() => createdRegistryShards.some((h) => Boolean(read(h).diagrams?.[id])), POLL).toBe(true)
    const { stopBridge, startBridge } = await import('./bridge')
    stopBridge()

    // The operator promotes while Paul is away: summary root, overlay heads.
    const objectHead = repoModule.repo.create<any>({ objects: {}, writeHeadVersion: 1 })
    const connectionHead = repoModule.repo.create<any>({ connections: {}, writeHeadVersion: 1 })
    ws.modelMeta.change((m: any) => {
      m.editsOverlayWriteHeadVersion = OVERLAY_WRITE_HEAD_VERSION
      m.editsObjectShardUrl = objectHead.url
      m.editsConnectionShardUrl = connectionHead.url
      m.editsObjectShardUrls = [objectHead.url]
      m.editsConnectionShardUrls = [connectionHead.url]
      m.staticBaseline = true
      m.deletedObjectIds = []
      m.deletedConnectionIds = []
    })
    ws.root.change((r: any) => { r.registrySummaryOnly = true })

    // Session 2: the reload lands on the SUMMARY contract. The browser still
    // holds its own copy of the registry document it wrote offline (the
    // classic overflow shard the root never named).
    const offlineShards = [...createdRegistryShards]
    heldInBrowser.push(...offlineShards)
    for (const shard of offlineShards) serverHolds.add(shard.documentId)
    createdRegistryShards = []
    vi.spyOn(repoModule, 'getRegistryShardHandles').mockResolvedValue([] as any)
    vi.spyOn(repoModule, 'getModelShardHandles').mockResolvedValue([] as any)
    await startBridge(DEFAULT_WORKSPACE_REF)

    // The creation reaches a document the server folds — an inbox ModelMeta
    // declares — never the root it may not write, never lost.
    const all = () => [...offlineShards, ...createdRegistryShards]
    await expect.poll(() => {
      const inboxes = [...(read(ws.modelMeta).registryInboxUrls ?? [])]
      return inboxes.some((url) => all().some((h) => h.url === url && Boolean(read(h).diagrams?.[id])))
    }, POLL).toBe(true)
    expect(read(ws.root).registryWriteUrl).toBeUndefined()
    expect([...read(ws.root).shardUrls]).toEqual([ws.shard.url])
  })

  /** Session 1 (classic, offline) writes a creation into a BASELINE shard the
   * root lists; the operator then promotes. Returns what session 2 needs. */
  async function offlineCreationInBaselineShard() {
    const ws = workspace()
    const baseline = repoModule.repo.create<any>({ diagrams: {} })
    ws.root.change((r: any) => { r.shardUrls.push(baseline.url) })
    wire(ws)
    vi.spyOn(repoModule, 'getRegistryShardHandles').mockResolvedValue([ws.shard, baseline] as any)
    const { startBridge, stopBridge } = await import('./bridge')
    await startBridge(DEFAULT_WORKSPACE_REF)
    const id = addDiagram()
    await expect.poll(() => Boolean(read(baseline).diagrams?.[id]), POLL).toBe(true)
    stopBridge()
    const objectHead = repoModule.repo.create<any>({ objects: {}, writeHeadVersion: 1 })
    const connectionHead = repoModule.repo.create<any>({ connections: {}, writeHeadVersion: 1 })
    ws.modelMeta.change((m: any) => {
      m.editsOverlayWriteHeadVersion = OVERLAY_WRITE_HEAD_VERSION
      m.editsObjectShardUrl = objectHead.url
      m.editsConnectionShardUrl = connectionHead.url
      m.editsObjectShardUrls = [objectHead.url]
      m.editsConnectionShardUrls = [connectionHead.url]
      m.staticBaseline = true
      m.deletedObjectIds = []
      m.deletedConnectionIds = []
    })
    ws.root.change((r: any) => { r.registrySummaryOnly = true })
    heldInBrowser.push(baseline)
    vi.spyOn(repoModule, 'getRegistryShardHandles').mockResolvedValue([] as any)
    vi.spyOn(repoModule, 'getModelShardHandles').mockResolvedValue([] as any)
    return { ws, baseline, id, startBridge }
  }

  it('the server-owned registry defect (a), journal ABSENT: an own entry of a fenced baseline shard is RE-HOMED into an inbox, and the ledger lets it go', async () => {
    const { ws, baseline, id, startBridge } = await offlineCreationInBaselineShard()
    mocks.fetchDiagramMeta.mockResolvedValue(undefined)
    createdRegistryShards = []
    await startBridge(DEFAULT_WORKSPACE_REF)
    await expect.poll(() => {
      const inboxes = [...(read(ws.modelMeta).registryInboxUrls ?? [])]
      return inboxes.some((url) => createdRegistryShards.some((h) => h.url === url && Boolean(read(h).diagrams?.[id])))
    }, POLL).toBe(true)
    const { __bridgeDurableHeadDocumentIdsForTest } = await import('./bridge')
    await expect.poll(() => __bridgeDurableHeadDocumentIdsForTest().includes(baseline.documentId), POLL).toBe(false)
    expect(read(ws.root).registryWriteUrl).toBeUndefined()
  })

  it('the server-owned registry C: from a ledger an OLDER build persisted (no `since`), the offline creation is still re-homed', async () => {
    const { ws, id, startBridge } = await offlineCreationInBaselineShard()
    const store = await memoryStore()
    const persisted = ((await store.get(DURABLE_LEDGER_KEY)) ?? []) as Array<Record<string, unknown>>
    expect(persisted.some((entry) => Array.isArray(entry.since)), 'anti-void: this build wrote a base').toBe(true)
    await store.set(DURABLE_LEDGER_KEY, persisted.map(({ since: _since, ...rest }) => rest))
    mocks.fetchDiagramMeta.mockResolvedValue(undefined)
    createdRegistryShards = []
    await startBridge(DEFAULT_WORKSPACE_REF)
    await expect.poll(() => {
      const inboxes = [...(read(ws.modelMeta).registryInboxUrls ?? [])]
      return inboxes.some((url) => createdRegistryShards.some((h) => h.url === url && Boolean(read(h).diagrams?.[id])))
    }, POLL).toBe(true)
  })

  // Milestone C changed this case: an own CREATION the server
  // serves has reached it (ids are minted by their creating browser; an
  // earlier re-homing folded it) — it is re-expressed, not pending work, so
  // the ledger lets the document go instead of holding "saving" for ever.
  it('the server-owned registry defect (a): an own CREATION the server already SERVES is not re-homed again, and the ledger lets the document go', async () => {
    const { baseline, id, startBridge } = await offlineCreationInBaselineShard()
    mocks.fetchDiagramMeta.mockImplementation(async (asked: string) => (asked === id ? { meta: diagramMeta(id, 'automerge:served') } as any : undefined))
    createdRegistryShards = []
    await startBridge(DEFAULT_WORKSPACE_REF)
    // The re-homing ASKED about the entry (anti-void), then had time to act.
    await expect.poll(() => mocks.fetchDiagramMeta.mock.calls.some(([asked]) => asked === id), POLL).toBe(true)
    const { __bridgeDurableHeadDocumentIdsForTest } = await import('./bridge')
    await expect.poll(() => __bridgeDurableHeadDocumentIdsForTest().includes(baseline.documentId), POLL).toBe(false)
    await new Promise((resolve) => setTimeout(resolve, 500))
    expect(createdRegistryShards.some((h) => Boolean(read(h).diagrams?.[id]))).toBe(false)
  })

  it('the server-owned registry C: an offline EDIT of a diagram the server SERVES is not re-homed, and the ledger keeps the document (honest "saving")', async () => {
    const { ws, baseline, acked, startBridge } = await ackedThenOfflineWrite((draft, id) => {
      draft.diagrams[id].name = 'renamed offline'
    })
    mocks.fetchDiagramMeta.mockImplementation(async (asked: string) => (asked === acked ? { meta: diagramMeta(acked, 'automerge:served') } as any : undefined))
    await startBridge(DEFAULT_WORKSPACE_REF)
    await expect.poll(() => mocks.fetchDiagramMeta.mock.calls.some(([asked]) => asked === acked), POLL).toBe(true)
    await new Promise((resolve) => setTimeout(resolve, 600))
    const { __bridgeDurableHeadDocumentIdsForTest } = await import('./bridge')
    expect(__bridgeDurableHeadDocumentIdsForTest()).toContain(baseline.documentId)
    expect(inboxIdsOf(ws)).not.toContain(acked)
  })

  it('the server-owned registry C (M4): the ledger lets a fenced document go only once its re-homed entry is IN an inbox and that inbox is flushed', async () => {
    const { baseline, id, startBridge } = await offlineCreationInBaselineShard()
    mocks.fetchDiagramMeta.mockResolvedValue(undefined)
    createdRegistryShards = []
    const isInbox = (h: DocHandle<any>) => read(h).registryInbox === 1
    let releaseFlush!: () => void
    const held = new Promise<void>((resolve) => { releaseFlush = resolve })
    const realFlush = repoModule.repo.flush.bind(repoModule.repo)
    vi.spyOn(repoModule.repo, 'flush').mockImplementation(async (ids?: DocumentId[]) => {
      if (ids?.some((d) => createdRegistryShards.some((h) => h.documentId === d && isInbox(h)))) await held
      return realFlush(ids)
    })
    const { __bridgeDurableHeadDocumentIdsForTest } = await import('./bridge')
    const inLedger = () => __bridgeDurableHeadDocumentIdsForTest().includes(baseline.documentId)
    const inInbox = () => createdRegistryShards.some((h) => isInbox(h) && Boolean(read(h).diagrams?.[id]))
    let seen = false
    let forgotTooEarly = false
    const sampler = setInterval(() => {
      if (inLedger()) seen = true
      else if (seen && !inInbox()) forgotTooEarly = true
    }, 2)
    try {
      await startBridge(DEFAULT_WORKSPACE_REF)
      await expect.poll(inInbox, POLL).toBe(true)
      // In the inbox, but its local flush is held: the ledger keeps the document.
      await new Promise((resolve) => setTimeout(resolve, 300))
      expect(inLedger()).toBe(true)
      releaseFlush()
      await expect.poll(inLedger, POLL).toBe(false)
    } finally {
      clearInterval(sampler)
      releaseFlush()
    }
    expect(seen, 'anti-void: the ledger held the document at boot').toBe(true)
    expect(forgotTooEarly, 'the ledger let go before the entry was in an inbox').toBe(false)
  })

  it('the server-owned registry defect (a): when the server cannot be ASKED, nothing is adopted and the ledger keeps the document', async () => {
    const { baseline, id, startBridge } = await offlineCreationInBaselineShard()
    mocks.fetchDiagramMeta.mockImplementation(async (asked: string) => { if (asked === id) throw new Error('offline'); return undefined })
    createdRegistryShards = []
    await startBridge(DEFAULT_WORKSPACE_REF)
    // The re-homing ASKED about the entry (anti-void), then had time to act.
    await expect.poll(() => mocks.fetchDiagramMeta.mock.calls.some(([asked]) => asked === id), POLL).toBe(true)
    await new Promise((resolve) => setTimeout(resolve, 500))
    expect(createdRegistryShards.some((h) => Boolean(read(h).diagrams?.[id]))).toBe(false)
    const { __bridgeDurableHeadDocumentIdsForTest } = await import('./bridge')
    expect(__bridgeDurableHeadDocumentIdsForTest()).toContain(baseline.documentId)
  })

  /** The operator promotes `ws` while the browser is away. */
  function promoteToSummary(ws: Workspace): void {
    const objectHead = repoModule.repo.create<any>({ objects: {}, writeHeadVersion: 1 })
    const connectionHead = repoModule.repo.create<any>({ connections: {}, writeHeadVersion: 1 })
    ws.modelMeta.change((m: any) => {
      m.editsOverlayWriteHeadVersion = OVERLAY_WRITE_HEAD_VERSION
      m.editsObjectShardUrl = objectHead.url
      m.editsConnectionShardUrl = connectionHead.url
      m.editsObjectShardUrls = [objectHead.url]
      m.editsConnectionShardUrls = [connectionHead.url]
      m.staticBaseline = true
      m.deletedObjectIds = []
      m.deletedConnectionIds = []
    })
    ws.root.change((r: any) => { r.registrySummaryOnly = true })
  }

  /** Session 1 (classic, ONLINE then offline): an own entry `acked` the server
   * acknowledged, then an offline change of the same document by the same tab
   * (`offline`, which the ledger entry reopens under the SAME actor).
   * Only the offline change is this browser's pending work. */
  async function ackedThenOfflineWrite(offline: (draft: any, acked: string) => void) {
    const ws = workspace()
    const baseline = repoModule.repo.create<any>({ diagrams: {} })
    ws.root.change((r: any) => { r.shardUrls.push(baseline.url) })
    wire(ws)
    vi.spyOn(repoModule, 'getRegistryShardHandles').mockResolvedValue([ws.shard, baseline] as any)
    const { startBridge, stopBridge, __bridgeDurableHeadDocumentIdsForTest } = await import('./bridge')
    await startBridge(DEFAULT_WORKSPACE_REF)
    const acked = addDiagram()
    await expect.poll(() => Boolean(read(baseline).diagrams?.[acked]), POLL).toBe(true)
    serverHolds.add(baseline.documentId)
    await expect.poll(() => __bridgeDurableHeadDocumentIdsForTest().includes(baseline.documentId), POLL).toBe(false)
    // Offline from here: nothing more is acknowledged.
    serverHolds.delete(baseline.documentId)
    const { changeWithDurabilityTracking } = await import('./durableSync')
    changeWithDurabilityTracking(baseline, (draft: any) => { offline(draft, acked) })
    await expect.poll(() => __bridgeDurableHeadDocumentIdsForTest().includes(baseline.documentId), POLL).toBe(true)
    await expect.poll(async () => JSON.stringify((await (await memoryStore()).get(DURABLE_LEDGER_KEY)) ?? null), POLL)
      .toContain(baseline.documentId)
    stopBridge()
    // Meanwhile another writer DELETED `acked` (the server answers 404 for it),
    // and the operator promoted.
    promoteToSummary(ws)
    heldInBrowser.push(baseline)
    vi.spyOn(repoModule, 'getRegistryShardHandles').mockResolvedValue([] as any)
    vi.spyOn(repoModule, 'getModelShardHandles').mockResolvedValue([] as any)
    mocks.fetchDiagramMeta.mockResolvedValue(undefined)
    createdRegistryShards = []
    return { ws, baseline, acked, startBridge }
  }

  const inboxIdsOf = (ws: Workspace) => {
    const inboxes = new Set([...(read(ws.modelMeta).registryInboxUrls ?? [])])
    return createdRegistryShards.filter((h) => inboxes.has(h.url)).flatMap((h) => Object.keys(read(h).diagrams ?? {}))
  }

  it('the server-owned registry C: re-homing adopts only the entries written AFTER the last acknowledged frontier — an acked own entry another writer deleted stays deleted', async () => {
    const offlineDoc = repoModule.repo.create<any>({
      name: 'Diagram dg-offline', type: 'container', objectIds: ['o1'], connectionIds: [], groupIds: [],
      layouts: {}, comments: {}, flows: {}, checkpoints: [],
    })
    const { ws, startBridge, acked } = await ackedThenOfflineWrite((draft) => {
      draft.diagrams['dg-offline'] = diagramMeta('dg-offline', offlineDoc.url)
    })
    await startBridge(DEFAULT_WORKSPACE_REF)
    // The offline creation is re-homed (anti-void: the pass ran)…
    await expect.poll(() => inboxIdsOf(ws), POLL).toContain('dg-offline')
    await new Promise((resolve) => setTimeout(resolve, 300))
    // …the acknowledged one, deleted by another writer since, is NOT resurrected.
    expect(inboxIdsOf(ws)).not.toContain(acked)
  })

  it('the server-owned registry C: an offline RENAME of an acked own entry another writer deleted is not re-homed (delete wins), and the ledger lets the document go', async () => {
    const { ws, baseline, acked, startBridge } = await ackedThenOfflineWrite((draft, id) => {
      draft.diagrams[id].name = 'renamed offline'
    })
    await startBridge(DEFAULT_WORKSPACE_REF)
    const { __bridgeDurableHeadDocumentIdsForTest } = await import('./bridge')
    // Asked about it (anti-void), then let go: nothing of it is pending work.
    await expect.poll(() => mocks.fetchDiagramMeta.mock.calls.some(([asked]) => asked === acked), POLL).toBe(true)
    await expect.poll(() => __bridgeDurableHeadDocumentIdsForTest().includes(baseline.documentId), POLL).toBe(false)
    // Time for any adoption's debounced write to land.
    await new Promise((resolve) => setTimeout(resolve, 600))
    expect(inboxIdsOf(ws)).not.toContain(acked)
  })

  it('a MINTED overflow shard is used at once, held out of the root, and published when the server acknowledges it', async () => {
    const ws = workspace()
    await boot(ws)
    const id = addDiagram()

    await expect.poll(() => createdRegistryShards.length, POLL).toBe(1)
    const [created] = createdRegistryShards
    await expect.poll(() => Object.keys(read(created).diagrams ?? {}), POLL).toEqual([id])
    // Held: the root does not point at a shard the server does not have …
    expect(read(ws.root).shardUrls).toEqual([ws.shard.url])
    // … the pointer is owed, persisted, with no write-head flag on a classic overflow …
    await expect.poll(async () => (await memoryStore()).get(DEFERRED_REFERENCES_KEY), POLL).toEqual([
      { holderDocumentId: ws.root.documentId, field: 'shardUrls', url: created.url },
    ])
    // … and the author still sees the diagram.
    expect(storeDiagramIds()).toEqual(['d1', id].sort())
    // A round has ASKED about the shard and been answered "not durable": the
    // pointer must survive that answer.
    await expect.poll(() => askedAbout(created.documentId), POLL).toBe(true)
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(read(ws.root).shardUrls).toEqual([ws.shard.url])

    serverHolds.add(created.documentId)

    await expect.poll(() => [...read(ws.root).shardUrls], POLL).toEqual([ws.shard.url, created.url])
    expect(read(ws.root).registryWriteUrl).toBeUndefined()
    await expect.poll(async () => (await memoryStore()).get(DEFERRED_REFERENCES_KEY), POLL).toEqual([])
  })

  it('a RANDOM-id shard is published after the local flush, as before (the server can only claim it through the pointer)', async () => {
    minted = false
    const ws = workspace()
    await boot(ws)
    addDiagram()

    await expect.poll(() => createdRegistryShards.length, POLL).toBe(1)
    await expect.poll(() => [...read(ws.root).shardUrls], POLL).toEqual([ws.shard.url, createdRegistryShards[0].url])
    expect(serverHolds.size).toBe(0)
    expect(await (await memoryStore()).get(DEFERRED_REFERENCES_KEY)).toBeUndefined()
  })

  it('after a reload, a held registry shard is loaded from the queue (the author sees its diagram) and published once acknowledged', async () => {
    const ws = workspace()
    const d2 = repoModule.repo.create<any>({
      name: 'Diagram d2', type: 'container', objectIds: [], connectionIds: [], groupIds: [],
      layouts: {}, comments: {}, flows: {}, checkpoints: [],
    })
    const held = repoModule.repo.create<any>({ diagrams: { d2: diagramMeta('d2', d2.url) } })
    heldInBrowser.push(held)
    const reference = { holderDocumentId: ws.root.documentId, field: 'shardUrls', url: held.url }
    await (await memoryStore()).set(DEFERRED_REFERENCES_KEY, [reference])

    await boot(ws)

    expect(storeDiagramIds()).toEqual(['d1', 'd2'])
    expect(read(ws.root).shardUrls).toEqual([ws.shard.url])
    // Re-entered in the durability ledger, so the round asks about it again.
    await expect.poll(() => askedAbout(held.documentId), POLL).toBe(true)
    // The flush routes an edit to d2 into the HELD shard, not a fresh one.
    useModelStore.getState().updateDiagram('d2', { name: 'Renamed d2' })
    await expect.poll(() => read(held).diagrams.d2.name, POLL).toBe('Renamed d2')
    expect(createdRegistryShards).toEqual([])

    serverHolds.add(held.documentId)

    await expect.poll(() => [...read(ws.root).shardUrls], POLL).toEqual([ws.shard.url, held.url])
    await expect.poll(async () => (await memoryStore()).get(DEFERRED_REFERENCES_KEY), POLL).toEqual([])
  })

  // the server-owned registry (1) replaced "a held WRITE-HEAD entry publishes both root fields in
  // one write": that was the client minting the registry head.
  it('the server-owned registry (1): a held WRITE-HEAD entry is declared as an inbox in ModelMeta, never written into the root', async () => {
    const ws = workspace()
    const held = repoModule.repo.create<any>({ diagrams: {} })
    heldInBrowser.push(held)
    await (await memoryStore()).set(DEFERRED_REFERENCES_KEY, [
      { holderDocumentId: ws.root.documentId, field: 'shardUrls', url: held.url, writeHead: true },
    ])
    await boot(ws)

    serverHolds.add(held.documentId)

    await expect.poll(() => [...(read(ws.modelMeta).registryInboxUrls ?? [])], POLL).toEqual([held.url])
    await expect.poll(async () => (await memoryStore()).get(DEFERRED_REFERENCES_KEY), POLL).toEqual([])
    expect(read(ws.root).registryWriteUrl).toBeUndefined()
    expect([...read(ws.root).shardUrls]).toEqual([ws.shard.url])
  })

  it('a registry entry and a model entry share the queue; neither resume counts a failure against the other', async () => {
    // The queue is one per workspace. A model resume that took every entry
    // would see the root's id as "not this ModelMeta" and give the registry
    // pointer up; the registry resume must likewise leave model entries alone.
    // Both entries are HELD (unpublished, loadable), so a failure counted by
    // the wrong resume stays visible as `resumeFailures` on the entry.
    const ws = workspace()
    const held = repoModule.repo.create<any>({ diagrams: {} })
    heldInBrowser.push(held)
    const heldObjects = repoModule.repo.create<any>({ objects: { o9: objectEntity('o9') } })

    const registryRef = { holderDocumentId: ws.root.documentId, field: 'shardUrls', url: held.url }
    const modelRef = { holderDocumentId: ws.modelMeta.documentId, field: 'objectShardUrls', url: heldObjects.url }
    await (await memoryStore()).set(DEFERRED_REFERENCES_KEY, [registryRef, modelRef])

    await boot(ws, [heldObjects])

    expect(useModelStore.getState().objects.map((o) => o.id).sort()).toEqual(['o1', 'o9'])
    await expect.poll(() => askedAbout(held.documentId) && askedAbout(heldObjects.documentId), POLL).toBe(true)
    expect(await (await memoryStore()).get(DEFERRED_REFERENCES_KEY)).toEqual([registryRef, modelRef])
  })

  it('a held registry shard this browser cannot load is retried on later boots and given up at the third', async () => {
    const ws = workspace()
    const reference = { holderDocumentId: ws.root.documentId, field: 'shardUrls', url: 'automerge:2j9Fq5ZQfRrR1CbGCJm5qUxZHfVh' }
    const store = await memoryStore()
    await store.set(DEFERRED_REFERENCES_KEY, [reference])
    const { stopBridge } = await import('./bridge')

    await boot(ws)
    await expect.poll(async () => store.get(DEFERRED_REFERENCES_KEY), POLL).toEqual([{ ...reference, resumeFailures: 1 }])
    stopBridge()
    await boot(ws)
    await expect.poll(async () => store.get(DEFERRED_REFERENCES_KEY), POLL).toEqual([{ ...reference, resumeFailures: 2 }])
    stopBridge()
    await boot(ws)
    await expect.poll(async () => store.get(DEFERRED_REFERENCES_KEY), POLL).toEqual([])
    expect(read(ws.root).shardUrls).toEqual([ws.shard.url])
  })

  it('held shards are resolved concurrently, so the resume costs the boot one bound, not one per entry', async () => {
    const ws = workspace()
    const store = await memoryStore()
    await store.set(DEFERRED_REFERENCES_KEY, [
      { holderDocumentId: ws.root.documentId, field: 'shardUrls', url: 'automerge:2j9Fq5ZQfRrR1CbGCJm5qUxZHfVh' },
      { holderDocumentId: ws.root.documentId, field: 'shardUrls', url: 'automerge:3Kx7Ux1tYxqf1hcLgCUuBUdmXjWi' },
      { holderDocumentId: ws.root.documentId, field: 'shardUrls', url: 'automerge:4LsZgbsPPgQ4fdr7NSs1aczR4Lxq' },
    ])
    heldFindDelayMs = 100

    await boot(ws)

    expect(vi.mocked(repoModule.findHeldRegistryShardHandle)).toHaveBeenCalledTimes(3)
    expect(heldFindsMaxInFlight).toBe(3)
  })

  it('when the held pointer cannot be queued, it is written after the local flush rather than lost with the session', async () => {
    const ws = workspace()
    const store = await memoryStore()
    await boot(ws)
    vi.spyOn(store, 'update').mockRejectedValue(new Error('IndexedDB is gone'))
    addDiagram()

    await expect.poll(() => createdRegistryShards.length, POLL).toBe(1)
    await expect.poll(() => [...read(ws.root).shardUrls], POLL)
      .toEqual([ws.shard.url, createdRegistryShards[0].url])
    expect(serverHolds.size).toBe(0) // written although the server never acknowledged it
  })

  it('a session that ends while a held shard is being found neither tracks nor holds it', async () => {
    // The find can take seconds; a workspace switch in between bumps the
    // epoch. Without the epoch read at resume ENTRY, the late find would put
    // this workspace's shard in the next session's ledger and hold.
    const ws = workspace()
    const held = repoModule.repo.create<any>({ diagrams: {} })
    heldInBrowser.push(held)
    const reference = { holderDocumentId: ws.root.documentId, field: 'shardUrls', url: held.url }
    const store = await memoryStore()
    await store.set(DEFERRED_REFERENCES_KEY, [reference])
    heldFindDelayMs = 300
    wire(ws)
    const { startBridge, stopBridge } = await import('./bridge')
    const booting = startBridge(DEFAULT_WORKSPACE_REF).catch(() => undefined)
    await expect.poll(() => heldFindsInFlight, POLL).toBe(1)
    stopBridge()
    serverHolds.add(held.documentId)
    await booting
    await new Promise((resolve) => setTimeout(resolve, 1_000))

    expect(askedAbout(held.documentId)).toBe(false)
    expect(read(ws.root).shardUrls).toEqual([ws.shard.url])
    // Still owed, for that workspace's next boot.
    expect(await store.get(DEFERRED_REFERENCES_KEY)).toEqual([reference])
  })

  it('an entry held for ANOTHER root is given up, never written into this root', async () => {
    const ws = workspace()
    const held = repoModule.repo.create<any>({ diagrams: {} })
    heldInBrowser.push(held)
    serverHolds.add(held.documentId)
    const reference = { holderDocumentId: 'a-root-this-workspace-replaced', field: 'shardUrls', url: held.url }
    await (await memoryStore()).set(DEFERRED_REFERENCES_KEY, [reference])

    await boot(ws)

    await expect.poll(async () => (await memoryStore()).get(DEFERRED_REFERENCES_KEY), POLL)
      .toEqual([{ ...reference, resumeFailures: 1 }])
    expect(vi.mocked(repoModule.findHeldRegistryShardHandle)).not.toHaveBeenCalled()
    await new Promise((resolve) => setTimeout(resolve, 500))
    expect(read(ws.root).shardUrls).toEqual([ws.shard.url])
  })

  it("a pointer acknowledged in one session is never written into the NEXT session's root", async () => {
    // The ack lands while the queue add is still pending; the session ends,
    // another workspace boots, then the add completes and the hold resumes.
    const wsA = workspace()
    const store = await memoryStore()
    await boot(wsA)
    let releaseAdd!: () => void
    const gate = new Promise<void>((resolve) => { releaseAdd = resolve })
    const update = store.update.bind(store)
    vi.spyOn(store, 'update').mockImplementation(async (key: string, fn: any) => {
      if (key === DEFERRED_REFERENCES_KEY) await gate
      return update(key, fn)
    })
    addDiagram()
    await expect.poll(() => createdRegistryShards.length, POLL).toBe(1)
    const [created] = createdRegistryShards
    const before = vi.mocked(durableSyncModule.acknowledgeDurableDocumentHeads).mock.calls.length
    serverHolds.add(created.documentId)
    await expect.poll(() => vi.mocked(durableSyncModule.acknowledgeDurableDocumentHeads).mock.calls.slice(before)
      .some(([documents]) => documents.some((d) => d.documentId === created.documentId)), POLL).toBe(true)
    await new Promise((resolve) => setTimeout(resolve, 100))
    ;(await import('./bridge')).stopBridge()
    const wsB = workspace()
    await boot(wsB)
    releaseAdd()
    await new Promise((resolve) => setTimeout(resolve, 500))

    expect(read(wsB.root).shardUrls).toEqual([wsB.shard.url])
  })

  it('when the queue add fails, the fallback pointer still waits for the LOCAL flush', async () => {
    const durableReferencesModule = await import('./durableReferences')
    const ws = workspace()
    const store = await memoryStore()
    await boot(ws)
    let flushed!: () => void
    vi.spyOn(durableReferencesModule, 'publishAfterDurableFlush').mockImplementation(async (_repo: any, publish: any) => {
      await new Promise<void>((resolve) => { flushed = resolve })
      publish()
    })
    vi.spyOn(store, 'update').mockRejectedValue(new Error('IndexedDB is gone'))
    addDiagram()

    await expect.poll(() => typeof flushed, POLL).toBe('function')
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(read(ws.root).shardUrls).toEqual([ws.shard.url])
    flushed()
    await expect.poll(() => [...read(ws.root).shardUrls], POLL).toEqual([ws.shard.url, createdRegistryShards[0].url])
  })

  it('a url the root gains twice (two tabs published one held shard) is loaded ONCE, live', async () => {
    const ws = workspace()
    await boot(ws)
    const d2 = repoModule.repo.create<any>({
      name: 'Diagram d2', type: 'container', objectIds: [], connectionIds: [], groupIds: [],
      layouts: {}, comments: {}, flows: {}, checkpoints: [],
    })
    const other = repoModule.repo.create<any>({ diagrams: { d2: diagramMeta('d2', d2.url) } })

    ws.root.change((root: any) => {
      root.shardUrls.push(other.url)
      root.shardUrls.push(other.url)
    })

    await expect.poll(() => storeDiagramIds(), POLL).toContain('d2')
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(useModelStore.getState().diagrams.map((d) => d.id).sort()).toEqual(['d1', 'd2'])
  })

  it('a queue that cannot be updated at boot neither stops the boot nor fails silently', async () => {
    // KvStore.update rejects when its IndexedDB read fails (it used to hang
    // there, and this resume is awaited by startBridge).
    const ws = workspace()
    const store = await memoryStore()
    const elsewhere = { holderDocumentId: 'a-root-this-workspace-replaced', field: 'shardUrls', url: 'automerge:2v8T6YWrMtUjdGWzE7Ju4Sf2Ziyt' }
    const published = { holderDocumentId: ws.root.documentId, field: 'shardUrls', url: ws.shard.url }
    await store.set(DEFERRED_REFERENCES_KEY, [elsewhere, published])
    const gone = new Error('IndexedDB is gone')
    vi.spyOn(store, 'update').mockRejectedValue(gone)

    await boot(ws)

    const warnedWith = (text: string) => vi.mocked(console.warn).mock.calls
      .some(([message, error]) => String(message).includes(text) && error === gone)
    await expect.poll(() => warnedWith("this boot's failure could not be counted"), POLL).toBe(true)
    await expect.poll(() => warnedWith('reference could not be dequeued'), POLL).toBe(true)
    vi.mocked(store.update).mockRestore()
    expect(await store.get(DEFERRED_REFERENCES_KEY)).toEqual([elsewhere, published])
  })

  it('a queued pointer the root already carries is dropped at boot, not published twice', async () => {
    const ws = workspace()
    await (await memoryStore()).set(DEFERRED_REFERENCES_KEY, [
      { holderDocumentId: ws.root.documentId, field: 'shardUrls', url: ws.shard.url },
    ])

    await boot(ws)

    await expect.poll(async () => (await memoryStore()).get(DEFERRED_REFERENCES_KEY), POLL).toEqual([])
    expect(read(ws.root).shardUrls).toEqual([ws.shard.url])
    expect(vi.mocked(repoModule.findHeldRegistryShardHandle)).not.toHaveBeenCalled()
  })
})

// ── summary workspace: the write head ────────────────────────────────────────

/** A summary-only workspace with NO write head yet: the first creation
 *  provisions one (findOrCreateSummaryWriteShard). */
function summaryWorkspace() {
  const repo = repoModule.repo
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
  const root = repo.create<RootDoc>({
    modelUrl: '',
    modelMetaUrl: meta.url,
    shardUrls: [registryBase.url],
    registrySummaryOnly: true,
  } as unknown as RootDoc)
  return { root, meta, registryBase }
}

describe('a summary workspace\'s new write head is published only after the server holds it', () => {
  beforeEach(async () => {
    const { __resetBootCachedRootFallbackForTest } = await import('./bridge')
    __resetBootCachedRootFallbackForTest()
    ;((await import('../modelQuery/kvStore')) as any).__resetMemoryStore()
    localStorage.clear()
    mocks.fetchDiagramRender.mockRejectedValue(new Error('offline in this suite'))
    mocks.fetchDiagramListPage.mockResolvedValue({ items: [], nextCursor: null, total: 0 })
    mocks.fetchDiagramMeta.mockResolvedValue(null)
    useModelStore.setState({
      objects: [], connections: [], groups: [], domains: [], tags: [],
      diagrams: [], comments: [], flows: [], decisionRecords: [],
      currentDiagramId: null, selectedItems: [], workspaceReadOnly: false,
      pendingDeletedObjectIds: [], pendingDeletedConnectionIds: [],
      pendingDeletedGroupIds: [], pendingDeletedDiagramIds: [], deletedDiagramIds: [],
    } as any)
    useAutomergeStatus.setState({
      status: 'connecting', ready: false, visualReady: false, editReady: false,
      projectedWorkspace: null, error: null, bootFallbackActive: false,
      workspaceContractStale: false,
    } as any)
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    vi.spyOn(repoModule, 'routeWorkspaceNetwork').mockResolvedValue(undefined)
    vi.spyOn(repoModule, 'cachedRootUrlFor').mockReturnValue(null)
    vi.spyOn(repoModule, 'lastAttemptedRootUrlFor').mockReturnValue(null)
    serverHolds = new Set()
    createdRegistryShards = []
    const createRegistryShard = repoModule.createRegistryShardHandle
    vi.spyOn(repoModule, 'createRegistryShardHandle').mockImplementation((initial) => {
      const handle = createRegistryShard(initial)
      createdRegistryShards.push(handle)
      return handle
    })
    vi.spyOn(repoModule, 'isMintedDocumentId').mockImplementation(
      (id: DocumentId) => createdRegistryShards.some((h) => h.documentId === id),
    )
    vi.spyOn(durableSyncModule, 'acknowledgeDurableDocumentHeads').mockImplementation(async (documents) =>
      documents.map(({ documentId }) => ({ documentId, durable: serverHolds.has(documentId) })))
  })

  afterEach(async () => {
    const { stopBridge } = await import('./bridge')
    stopBridge()
    vi.restoreAllMocks()
    localStorage.clear()
  })

  it('after a reload, new diagrams go into the HELD write head, not a second one', async () => {
    const ws = summaryWorkspace()
    const head = repoModule.repo.create<RegistryShard>({ diagrams: {} } as RegistryShard)
    await (await memoryStore()).set(DEFERRED_REFERENCES_KEY, [
      { holderDocumentId: ws.root.documentId, field: 'shardUrls', url: head.url, writeHead: true },
    ])
    vi.spyOn(repoModule, 'findHeldRegistryShardHandle').mockImplementation(async (url: string) => {
      if (url !== head.url) throw new Error('not in this browser')
      return head as any
    })
    vi.spyOn(repoModule, 'getRootHandle').mockResolvedValue(ws.root as any)
    vi.spyOn(repoModule, 'findModelMetaHandle').mockResolvedValue(ws.meta as any)
    vi.spyOn(repoModule, 'getRegistryShardHandles').mockResolvedValue([] as any)
    vi.spyOn(repoModule, 'getModelShardHandles').mockResolvedValue([] as any)
    const { startBridge } = await import('./bridge')
    await startBridge(DEFAULT_WORKSPACE_REF)

    const id = addDiagram()

    await expect.poll(() => Object.keys(read(head).diagrams ?? {}), POLL).toEqual([id])
    expect(createdRegistryShards).toEqual([])
    // the server-owned registry (1): the held document an older build minted as a "write head"
    // is published as this client's INBOX (folded by the server), never into
    // the root it is not allowed to write.
    serverHolds.add(head.documentId)
    await expect.poll(() => [...(read(ws.meta).registryInboxUrls ?? [])], POLL).toEqual([head.url])
    expect(read(ws.root).registryWriteUrl).toBeUndefined()
  })

  // the server-owned registry exit (1). These two replace "holds shardUrls AND registryWriteUrl
  // until the acknowledgement, then writes both", which pinned the defect: the
  // CLIENT minted the registry head and repointed the root at it.
  it('the server-owned registry (1): with no head, a creation lands in the client INBOX, declared in ModelMeta; the root is never written', async () => {
    const ws = summaryWorkspace()
    vi.spyOn(repoModule, 'getRootHandle').mockResolvedValue(ws.root as any)
    vi.spyOn(repoModule, 'findModelMetaHandle').mockResolvedValue(ws.meta as any)
    vi.spyOn(repoModule, 'getRegistryShardHandles').mockResolvedValue([] as any)
    vi.spyOn(repoModule, 'getModelShardHandles').mockResolvedValue([] as any)
    const { startBridge, isRegistrySummaryOnlyActive } = await import('./bridge')
    await startBridge(DEFAULT_WORKSPACE_REF)
    expect(isRegistrySummaryOnlyActive()).toBe(true)

    const id = addDiagram()

    await expect.poll(() => createdRegistryShards.length, POLL).toBe(1)
    const [inbox] = createdRegistryShards
    await expect.poll(() => Object.keys(read(inbox).diagrams ?? {}), POLL).toEqual([id])
    expect(read(inbox).registryInbox).toBe(1)
    await expect.poll(() => [...(read(ws.meta).registryInboxUrls ?? [])], POLL).toEqual([inbox.url])
    serverHolds.add(inbox.documentId)
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(read(ws.root).registryWriteUrl).toBeUndefined()
    expect([...read(ws.root).shardUrls]).toEqual([ws.registryBase.url])
  })

  it('the server-owned registry (1): the inbox is RECORDED for the workspace and rolls over at SHARD_SIZE into a second declared inbox', async () => {
    const ws = summaryWorkspace()
    vi.spyOn(repoModule, 'getRootHandle').mockResolvedValue(ws.root as any)
    vi.spyOn(repoModule, 'findModelMetaHandle').mockResolvedValue(ws.meta as any)
    vi.spyOn(repoModule, 'getRegistryShardHandles').mockResolvedValue([] as any)
    vi.spyOn(repoModule, 'getModelShardHandles').mockResolvedValue([] as any)
    const { startBridge, REGISTRY_INBOX_KEY } = await import('./bridge')
    await startBridge(DEFAULT_WORKSPACE_REF)

    const first = addDiagram()
    await expect.poll(() => createdRegistryShards.length, POLL).toBe(1)
    const [inbox1] = createdRegistryShards
    await expect.poll(() => Object.keys(read(inbox1).diagrams ?? {}), POLL).toEqual([first])
    await expect.poll(async () => (await memoryStore()).get(REGISTRY_INBOX_KEY), POLL).toBe(inbox1.url)

    // SHARD_SIZE is 1 in this file: the inbox is full, the next creation opens
    // a second INBOX (never a head) and the record follows it.
    const second = addDiagram()
    await expect.poll(() => createdRegistryShards.length, POLL).toBe(2)
    const inbox2 = createdRegistryShards[1]
    await expect.poll(() => Object.keys(read(inbox2).diagrams ?? {}), POLL).toEqual([second])
    expect(read(inbox2).registryInbox).toBe(1)
    await expect.poll(() => [...(read(ws.meta).registryInboxUrls ?? [])], POLL).toEqual([inbox1.url, inbox2.url])
    await expect.poll(async () => (await memoryStore()).get(REGISTRY_INBOX_KEY), POLL).toBe(inbox2.url)
    expect(read(ws.root).registryWriteUrl).toBeUndefined()
  })

  it('the server-owned registry (1): a reload REUSES the recorded inbox instead of opening another', async () => {
    const ws = summaryWorkspace()
    const recorded = repoModule.repo.create<RegistryShard>({ diagrams: {}, registryInbox: 1 } as RegistryShard)
    const { REGISTRY_INBOX_KEY } = await import('./bridge')
    await (await memoryStore()).set(REGISTRY_INBOX_KEY, recorded.url)
    vi.spyOn(repoModule, 'findHeldRegistryShardHandle').mockImplementation(async (url: string) => {
      if (url !== recorded.url) throw new Error('not in this browser')
      return recorded as any
    })
    vi.spyOn(repoModule, 'getRootHandle').mockResolvedValue(ws.root as any)
    vi.spyOn(repoModule, 'findModelMetaHandle').mockResolvedValue(ws.meta as any)
    vi.spyOn(repoModule, 'getRegistryShardHandles').mockResolvedValue([] as any)
    vi.spyOn(repoModule, 'getModelShardHandles').mockResolvedValue([] as any)
    const { startBridge } = await import('./bridge')
    await startBridge(DEFAULT_WORKSPACE_REF)

    const id = addDiagram()

    await expect.poll(() => Object.keys(read(recorded).diagrams ?? {}), POLL).toEqual([id])
    expect(createdRegistryShards).toEqual([])
  })

  it('the server-owned registry C (I2): a recorded inbox ModelMeta does not list (installed before the ModelMeta resolves) is declared in THIS session', async () => {
    const ws = summaryWorkspace()
    const recorded = repoModule.repo.create<RegistryShard>({ diagrams: {}, registryInbox: 1 } as RegistryShard)
    const { REGISTRY_INBOX_KEY } = await import('./bridge')
    await (await memoryStore()).set(REGISTRY_INBOX_KEY, recorded.url)
    vi.spyOn(repoModule, 'findHeldRegistryShardHandle').mockImplementation(async (url: string) => {
      if (url !== recorded.url) throw new Error('not in this browser')
      return recorded as any
    })
    vi.spyOn(repoModule, 'getRootHandle').mockResolvedValue(ws.root as any)
    vi.spyOn(repoModule, 'findModelMetaHandle').mockResolvedValue(ws.meta as any)
    vi.spyOn(repoModule, 'getRegistryShardHandles').mockResolvedValue([] as any)
    vi.spyOn(repoModule, 'getModelShardHandles').mockResolvedValue([] as any)
    const { startBridge, __summaryWriteStateForTest } = await import('./bridge')
    await startBridge(DEFAULT_WORKSPACE_REF)
    expect(__summaryWriteStateForTest().inboxes, 'anti-void: the recorded inbox was installed').toContain(recorded.url)
    await expect.poll(() => [...(read(ws.meta).registryInboxUrls ?? [])], POLL).toEqual([recorded.url])
  })

  it('the server-owned registry C (I2): an inbox minted while its flush is in flight across a ModelMeta change is declared in the CURRENT ModelMeta', async () => {
    const ws = summaryWorkspace()
    vi.spyOn(repoModule, 'getRootHandle').mockResolvedValue(ws.root as any)
    vi.spyOn(repoModule, 'findModelMetaHandle').mockResolvedValue(ws.meta as any)
    vi.spyOn(repoModule, 'getRegistryShardHandles').mockResolvedValue([] as any)
    vi.spyOn(repoModule, 'getModelShardHandles').mockResolvedValue([] as any)
    const { startBridge, __replaceModelMetaHandleForTest } = await import('./bridge')
    await startBridge(DEFAULT_WORKSPACE_REF)
    // The inbox's local flush (the whole-repo flush before the pointer) is held…
    let releaseFlush!: () => void
    const held = new Promise<void>((resolve) => { releaseFlush = resolve })
    let flushHeld = false
    const realFlush = repoModule.repo.flush.bind(repoModule.repo)
    vi.spyOn(repoModule.repo, 'flush').mockImplementation(async (ids?: DocumentId[]) => {
      if (!ids) { flushHeld = true; await held }
      return realFlush(ids)
    })
    const id = addDiagram()
    await expect.poll(() => createdRegistryShards.length, POLL).toBe(1)
    const [inbox] = createdRegistryShards
    await expect.poll(() => Boolean(read(inbox).diagrams?.[id]), POLL).toBe(true)
    await expect.poll(() => flushHeld, POLL).toBe(true)
    // Another write pass while the flush is held: an inbox not yet flushed
    // locally is never declared (content before pointer).
    useModelStore.getState().updateDiagram(id, { name: 'renamed while held' })
    await expect.poll(() => read(inbox).diagrams?.[id]?.name, POLL).toBe('renamed while held')
    expect([...(read(ws.meta).registryInboxUrls ?? [])]).toEqual([])
    // …while the session moves to another ModelMeta (the epoch hop's swap).
    const nextMeta = repoModule.repo.create<ModelMeta>({ ...(JSON.parse(JSON.stringify(read(ws.meta))) as ModelMeta) })
    __replaceModelMetaHandleForTest(nextMeta as any)
    releaseFlush()
    await expect.poll(() => [...(read(nextMeta).registryInboxUrls ?? [])], POLL).toEqual([inbox.url])
  })

  it('the server-owned registry C (I2): an inbox flushed while the session has NO ModelMeta handle is declared by a later write pass once one is installed', async () => {
    const ws = summaryWorkspace()
    vi.spyOn(repoModule, 'getRootHandle').mockResolvedValue(ws.root as any)
    vi.spyOn(repoModule, 'findModelMetaHandle').mockResolvedValue(ws.meta as any)
    vi.spyOn(repoModule, 'getRegistryShardHandles').mockResolvedValue([] as any)
    vi.spyOn(repoModule, 'getModelShardHandles').mockResolvedValue([] as any)
    const { startBridge, __replaceModelMetaHandleForTest } = await import('./bridge')
    await startBridge(DEFAULT_WORKSPACE_REF)
    let releaseFlush!: () => void
    const held = new Promise<void>((resolve) => { releaseFlush = resolve })
    let flushHeld = false
    const realFlush = repoModule.repo.flush.bind(repoModule.repo)
    vi.spyOn(repoModule.repo, 'flush').mockImplementation(async (ids?: DocumentId[]) => {
      if (!ids) { flushHeld = true; await held }
      return realFlush(ids)
    })
    const id = addDiagram()
    await expect.poll(() => createdRegistryShards.length, POLL).toBe(1)
    const [inbox] = createdRegistryShards
    await expect.poll(() => flushHeld, POLL).toBe(true)
    // The flush completes while there is no ModelMeta handle (degraded)…
    __replaceModelMetaHandleForTest(null)
    releaseFlush()
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect([...(read(ws.meta).registryInboxUrls ?? [])]).toEqual([])
    // …one comes back (assignment only), and the next write pass declares.
    __replaceModelMetaHandleForTest(ws.meta as any)
    useModelStore.getState().updateDiagram(id, { name: 'a later edit' })
    await expect.poll(() => [...(read(ws.meta).registryInboxUrls ?? [])], POLL).toEqual([inbox.url])
  })

  it('the server-owned registry C (I1): the inbox STAMPS each field it changes — every field at creation, only `name` on a rename, `$deleted` on a deletion', async () => {
    const ws = summaryWorkspace()
    vi.spyOn(repoModule, 'getRootHandle').mockResolvedValue(ws.root as any)
    vi.spyOn(repoModule, 'findModelMetaHandle').mockResolvedValue(ws.meta as any)
    vi.spyOn(repoModule, 'getRegistryShardHandles').mockResolvedValue([] as any)
    vi.spyOn(repoModule, 'getModelShardHandles').mockResolvedValue([] as any)
    const { startBridge } = await import('./bridge')
    await startBridge(DEFAULT_WORKSPACE_REF)
    const id = addDiagram()
    await expect.poll(() => createdRegistryShards.length, POLL).toBe(1)
    const [inbox] = createdRegistryShards
    await expect.poll(() => Boolean(read(inbox).diagrams?.[id]), POLL).toBe(true)
    const created = { ...(read(inbox).editedAt?.[id] ?? {}) } as Record<string, number>
    // Every field the entry carries, one stamp.
    expect(Object.keys(created).sort()).toEqual(Object.keys(read(inbox).diagrams[id]).sort())
    expect(new Set(Object.values(created)).size).toBe(1)
    const at = Object.values(created)[0]!

    useModelStore.getState().updateDiagram(id, { name: 'Renamed' })
    await expect.poll(() => read(inbox).diagrams?.[id]?.name, POLL).toBe('Renamed')
    const renamed = read(inbox).editedAt[id] as Record<string, number>
    expect(renamed.name).toBeGreaterThan(at)
    for (const field of Object.keys(created).filter((f) => f !== 'name')) expect(renamed[field], field).toBe(at)

    // An idle write pass stamps nothing.
    const heads = inbox.heads()
    useModelStore.getState().updateDiagram(id, { name: 'Renamed' })
    await new Promise((resolve) => setTimeout(resolve, 400))
    expect(inbox.heads()).toEqual(heads)

    useModelStore.getState().deleteDiagram(id)
    await expect.poll(() => Boolean(read(inbox).diagrams?.[id]), POLL).toBe(false)
    expect(read(inbox).editedAt[id].$deleted).toBeGreaterThan(renamed.name)
    expect(read(inbox).editedAt[id].name, 'the stamps are kept').toBe(renamed.name)
  })

  it('the server-owned registry C: a value the head witness already holds (another writer\'s) is NOT stamped when this client writes it', async () => {
    const ws = summaryWorkspace()
    const head = repoModule.repo.create<RegistryShard>({ diagrams: {} } as RegistryShard)
    ws.root.change((root: any) => { root.registryWriteUrl = head.url })
    vi.spyOn(repoModule, 'getRootHandle').mockResolvedValue(ws.root as any)
    vi.spyOn(repoModule, 'findModelMetaHandle').mockResolvedValue(ws.meta as any)
    vi.spyOn(repoModule, 'getRegistryShardHandles').mockResolvedValue([] as any)
    vi.spyOn(repoModule, 'getModelShardHandles').mockResolvedValue([] as any)
    const { startBridge, __summaryWriteStateForTest } = await import('./bridge')
    await startBridge(DEFAULT_WORKSPACE_REF)
    expect(__summaryWriteStateForTest().shards, 'anti-void: the head witness is loaded').toContain(head.url)
    const id = addDiagram()
    await expect.poll(() => createdRegistryShards.length, POLL).toBe(1)
    const [inbox] = createdRegistryShards
    await expect.poll(() => Boolean(read(inbox).diagrams?.[id]), POLL).toBe(true)
    const at = read(inbox).editedAt[id].name as number
    // The server folded it, then another writer renamed it: the head witness
    // says 'Marie renamed it'. This client's store takes that value.
    head.change((doc: any) => { doc.diagrams[id] = { ...JSON.parse(JSON.stringify(read(inbox).diagrams[id])), name: 'Marie renamed it' } })
    useModelStore.getState().updateDiagram(id, { name: 'Marie renamed it' })
    // Then this client edits ANOTHER field: that write carries the adopted
    // name along, but only the field it edits is stamped.
    useModelStore.getState().updateDiagram(id, { type: 'component' } as any)
    await expect.poll(() => read(inbox).diagrams?.[id]?.type, POLL).toBe('component')
    expect(read(inbox).diagrams[id].name).toBe('Marie renamed it')
    expect(read(inbox).editedAt[id].type, 'the edited field is stamped').toBeGreaterThan(at)
    expect(read(inbox).editedAt[id].name, 'an adopted value keeps its old stamp').toBe(at)
  })

  it('the server-owned registry C (M5): a head that installs LATE in the boot, after the recorded inbox, does not take an own entry\'s index away from the INBOX', async () => {
    const ws = summaryWorkspace()
    const head = repoModule.repo.create<RegistryShard>({ diagrams: {} } as RegistryShard)
    const own = diagramMeta('dg-own-folded', 'automerge:own')
    // Last session: created into this browser's inbox; the server folded it.
    const recorded = repoModule.repo.create<RegistryShard>({ diagrams: { [own.id]: own }, registryInbox: 1 } as any)
    head.change((doc: any) => { doc.diagrams[own.id] = { ...own } })
    ws.root.change((root: any) => { root.registryWriteUrl = head.url })
    const { REGISTRY_INBOX_KEY } = await import('./bridge')
    await (await memoryStore()).set(REGISTRY_INBOX_KEY, recorded.url)
    let releaseHead!: () => void
    const headReady = new Promise<void>((resolve) => { releaseHead = resolve })
    vi.spyOn(repoModule, 'findHeldRegistryShardHandle').mockImplementation(async (url: string) => {
      if (url !== recorded.url) throw new Error('not in this browser')
      // The head finishes syncing right AFTER the inbox is installed, while
      // the boot is still on its way to the registry index.
      setTimeout(releaseHead, 0)
      return recorded as any
    })
    const actual = handleRetryModule.resolveReadyHandleWithRetry
    vi.spyOn(handleRetryModule, 'resolveReadyHandleWithRetry').mockImplementation((async (r: any, url: any, options: any) => {
      if (url === head.url) { await headReady; return head }
      return actual(r, url, options)
    }) as any)
    vi.spyOn(repoModule, 'getRootHandle').mockResolvedValue(ws.root as any)
    vi.spyOn(repoModule, 'findModelMetaHandle').mockResolvedValue(ws.meta as any)
    vi.spyOn(repoModule, 'getRegistryShardHandles').mockResolvedValue([] as any)
    vi.spyOn(repoModule, 'getModelShardHandles').mockResolvedValue([] as any)
    const { startBridge, __summaryWriteStateForTest } = await import('./bridge')
    await startBridge(DEFAULT_WORKSPACE_REF)
    const state = __summaryWriteStateForTest()
    // Anti-void: the head did install, and after the inbox.
    expect(state.shards.indexOf(head.url)).toBeGreaterThan(state.shards.indexOf(recorded.url))
    expect(state.shards.indexOf(recorded.url)).toBeGreaterThanOrEqual(0)
    expect(state.shardOf[own.id]).toBe(recorded.url)
  }, 15_000)

  it('the server-owned registry C (M5): after a LATE head lists an own diagram (the fold), deleting it still removes it from the INBOX', async () => {
    const ws = summaryWorkspace()
    const head = repoModule.repo.create<RegistryShard>({ diagrams: {} } as RegistryShard)
    ws.root.change((root: any) => { root.registryWriteUrl = head.url })
    vi.spyOn(repoModule, 'getRootHandle').mockResolvedValue(ws.root as any)
    vi.spyOn(repoModule, 'findModelMetaHandle').mockResolvedValue(ws.meta as any)
    vi.spyOn(repoModule, 'getRegistryShardHandles').mockResolvedValue([] as any)
    vi.spyOn(repoModule, 'getModelShardHandles').mockResolvedValue([] as any)
    // The head is still syncing at boot: it installs LATE, after the inbox.
    let releaseHead!: () => void
    const headReady = new Promise<void>((resolve) => { releaseHead = resolve })
    const actual = handleRetryModule.resolveReadyHandleWithRetry
    vi.spyOn(handleRetryModule, 'resolveReadyHandleWithRetry').mockImplementation((async (r: any, url: any, options: any) => {
      if (url === head.url) { await headReady; return head }
      return actual(r, url, options)
    }) as any)
    const { startBridge, __summaryWriteStateForTest } = await import('./bridge')
    await startBridge(DEFAULT_WORKSPACE_REF)
    const id = addDiagram()
    await expect.poll(() => createdRegistryShards.length, POLL).toBe(1)
    const [inbox] = createdRegistryShards
    await expect.poll(() => Boolean(read(inbox).diagrams?.[id]), POLL).toBe(true)
    expect(__summaryWriteStateForTest().shards, 'anti-void: the head is not installed yet').not.toContain(head.url)
    releaseHead()
    await expect.poll(() => __summaryWriteStateForTest().shards.includes(head.url), POLL).toBe(true)
    // The server folds the creation into its head (a change of a loaded shard).
    head.change((doc: any) => { doc.diagrams[id] = JSON.parse(JSON.stringify(read(inbox).diagrams[id])) })
    await new Promise((resolve) => setTimeout(resolve, 300))

    useModelStore.getState().deleteDiagram(id)
    await expect.poll(() => Boolean(read(inbox).diagrams?.[id]), POLL).toBe(false)
    expect(read(head).diagrams[id], 'the client never writes the head').toBeTruthy()
  }, 15_000)

  it('the server-owned registry (1): the head the root names is never written by the client; creations go into the inbox', async () => {
    const ws = summaryWorkspace()
    const head = repoModule.repo.create<RegistryShard>({ diagrams: {} } as RegistryShard)
    ws.root.change((root: any) => { root.registryWriteUrl = head.url })
    vi.spyOn(repoModule, 'getRootHandle').mockResolvedValue(ws.root as any)
    vi.spyOn(repoModule, 'findModelMetaHandle').mockResolvedValue(ws.meta as any)
    vi.spyOn(repoModule, 'getRegistryShardHandles').mockResolvedValue([] as any)
    vi.spyOn(repoModule, 'getModelShardHandles').mockResolvedValue([] as any)
    const { startBridge } = await import('./bridge')
    await startBridge(DEFAULT_WORKSPACE_REF)
    const headsBefore = head.heads()

    const id = addDiagram()

    await expect.poll(() => createdRegistryShards.length, POLL).toBe(1)
    const [inbox] = createdRegistryShards
    await expect.poll(() => Object.keys(read(inbox).diagrams ?? {}), POLL).toEqual([id])
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(head.heads()).toEqual(headsBefore)
    expect(read(ws.root).registryWriteUrl).toBe(head.url)
  })
})
