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
 * the durability-journal namespace fix — the durability ledger follows the RESOLVED workspace, not
 * the text of the ref.
 *
 * Before: a session opened by a deep link (`default/V1`) kept its ledger
 * under `default/V1`, one opened from the menu (`default/current`, resolving
 * to V1) under `default/current`. Same documents, two ledgers: a debt left by
 * one was neither counted nor re-presented by the other, and the badge said
 * Synced over it.
 *
 * The REAL bridge under boot-from-server, two sessions on one Repo and one
 * persisted key/value base (the bridgeRepointCarry.test.ts fixture), the
 * server unreachable so nothing is ever acknowledged.
 */

// @vitest-environment jsdom

/* eslint-disable @typescript-eslint/no-explicit-any */

import { getHeads } from '@automerge/automerge'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DocumentId, PeerId } from '@automerge/automerge-repo'
import * as repoModule from './repo'
import { repo } from './repo'
import { OVERLAY_WRITE_HEAD_VERSION } from './overlayWriteHead'
import type { ModelMeta, RegistryShard, RootDoc } from './types'
import { setActiveWorkspaceRef, type WorkspaceRef } from './workspace'
import { __resetResolvedWorkspacesForTest, rememberResolvedWorkspace } from './workspaceBinding'
import { createMemoryKvStore, workspaceKvStore, __setWorkspaceKvBaseForTest } from '../modelQuery/kvStore'
import {
  ALIAS_DURABILITY_HISTORY_KEY,
  ALIAS_DURABILITY_POINTER_KEY,
  ALIAS_LEDGER_NAMESPACES_KEY,
  __resetDurabilityNamespacesForTest,
  durabilityNamespaceFor,
} from './durabilityNamespace'
import { ENTITY_INTENT_JOURNAL_LAYOUTS, pendingEntityIntents } from './entityIntents'
import { useModelStore } from '../../stores/modelStore'
import { useAutomergeStatus } from '../../stores/automergeStatusStore'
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

const MENU: WorkspaceRef = { landscapeId: 'default', versionId: 'current' }
const DEEP_LINK: WorkspaceRef = { landscapeId: 'default', versionId: 'V1' }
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
  return { root, meta, shard }
}
type Graph = ReturnType<typeof versionGraph>

const read = (handle: { doc(): unknown }) => handle.doc() as any

/** Boot the real bridge on `graph` through `ref`. A `current` ref's root
 * fetch names `resolvesTo` — the `root-fetch` basis `documentsWorkspaceFor`
 * trusts. `gate`, when given, holds the root resolution until it settles. */
async function boot(graph: Graph, ref: WorkspaceRef, resolvesTo = 'V1', gate?: Promise<void>) {
  setActiveWorkspaceRef(ref)
  vi.spyOn(repoModule, 'getRootHandle').mockImplementation(async () => {
    if (gate) await gate
    if (ref.versionId === 'current') {
      rememberResolvedWorkspace(ref, { landscapeId: 'default', versionId: resolvesTo }, { from: 'root-fetch', rootUrl: graph.root.url })
    }
    return graph.root as any
  })
  vi.spyOn(repoModule, 'findModelMetaHandle').mockResolvedValue(graph.meta as any)
  vi.spyOn(repoModule, 'getRegistryShardHandles').mockResolvedValue([graph.shard] as any)
  vi.spyOn(repoModule, 'getModelShardHandles').mockResolvedValue([] as any)
  const { startBridge, isBootFromServerActive } = await import('./bridge')
  await startBridge(ref)
  expect(isBootFromServerActive(), 'the creation is journaled under boot-from-server only: VOID').toBe(true)
}

async function settleWrites(): Promise<void> {
  for (const ms of [300, 0, 0, 100, 0, 0]) await new Promise((resolve) => setTimeout(resolve, ms))
}

async function persistedLedgerIds(namespace: string): Promise<string[]> {
  const entries = await workspaceKvStore(namespace).get<Array<{ documentId: string }>>(LEDGER_KEY)
  return (entries ?? []).map((entry) => entry.documentId)
}

/** The journal records in `namespace` a session of the `current` ref wrote
 * (every key, every array value) — not the ones it adopted from a deep link,
 * which are pinned to their version and stay there by design. (The journals
 * are module state: a pinned record an earlier test adopted is still in
 * memory here.) */
async function aliasRecords(namespace: string): Promise<number> {
  const rows = await workspaceKvStore(namespace).scanPrefix<unknown>('')
  return rows.flatMap(([, value]) => (Array.isArray(value) ? value : []))
    .filter((record) => (record as { workspaceKey?: unknown } | null)?.workspaceKey === 'default/current'
      && (record as { pinnedWorkspaceKey?: unknown }).pinnedWorkspaceKey === undefined).length
}

/** The durability endpoint answers every document durable (the server is
 * up and holds them); everything else is unreachable. */
function answerDurable(): void {
  vi.mocked(apiFetch).mockImplementation(async (url, init) => {
    if (String(url).includes('/api/automerge/durable-heads')) {
      const { documents } = JSON.parse(String(init?.body)) as { documents: Array<{ documentId: string }> }
      return new Response(JSON.stringify({ documents: documents.map(({ documentId }) => ({ documentId, durable: true })) }), { status: 200 })
    }
    throw new TypeError('Failed to fetch')
  })
}

async function owed(): Promise<string[]> {
  const { __bridgeDurableHeadDocumentIdsForTest } = await import('./bridge')
  return __bridgeDurableHeadDocumentIdsForTest().slice()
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

/** Session 1, through `ref`: a diagram created with the server unreachable;
 * stopped once the persisted ledger owes both carriers. */
async function createOffline(graph: Graph, ref: WorkspaceRef): Promise<{ oldDocId: string }> {
  await boot(graph, ref)
  const diagramId = useModelStore.getState().addDiagram({
    name: 'Made offline', type: 'context', objectIds: [], connectionIds: [], groupIds: [], layouts: {},
  } as any)
  await settleWrites()
  await vi.waitFor(() => expect(read(graph.shard).diagrams[diagramId]?.docUrl).toBeTruthy(), { timeout: 5_000 })
  const oldDocId = String(read(graph.shard).diagrams[diagramId].docUrl).slice('automerge:'.length)
  // Persisted — wherever the build keeps it (the same wait runs against the
  // build before the fix, so the RED there is the next session's, not this
  // setup's). Where the fix keeps it is asserted below.
  await vi.waitFor(async () => expect([
    ...await persistedLedgerIds('default/V1'), ...await persistedLedgerIds(`default/${ref.versionId}`),
  ]).toEqual(expect.arrayContaining([graph.shard.documentId, oldDocId])), { timeout: 5_000 })
  const { stopBridge } = await import('./bridge')
  stopBridge()
  await settleWrites()
  resetStores()
  return { oldDocId }
}

/** The next session counts the debt and presents the documents to its server. */
async function expectOwedAndPresented(graph: Graph, oldDocId: string): Promise<void> {
  await vi.waitFor(async () => expect(await owed()).toEqual(
    expect.arrayContaining([graph.shard.documentId, oldDocId]),
  ), { timeout: 5_000 })
  const { activeDocumentShare } = repoModule
  await expect(activeDocumentShare.shareConfig.access(peer, oldDocId as DocumentId)).resolves.toBe(true)
  await settleWrites()
  expect(useAutomergeStatus.getState().status, 'the badge says Synced over an unacknowledged document').not.toBe('ready')
}

describe('the durability-journal namespace fix — the durability ledger follows the resolved workspace, not the ref text', () => {
  beforeEach(async () => {
    const { __resetBootCachedRootFallbackForTest } = await import('./bridge')
    __resetBootCachedRootFallbackForTest()
    localStorage.clear()
    localStorage.setItem('maplespire:bootFromServer', 'true')
    __setWorkspaceKvBaseForTest(createMemoryKvStore())
    vi.mocked(apiFetch).mockImplementation(async () => { throw new TypeError('Failed to fetch') })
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
    __resetResolvedWorkspacesForTest()
    __setWorkspaceKvBaseForTest(null)
    __resetDurabilityNamespacesForTest()
    localStorage.clear()
    vi.restoreAllMocks()
  })

  it('a debt left through a deep link is counted and presented by a session opened from the menu', async () => {
    const v1 = versionGraph()
    const { oldDocId } = await createOffline(v1, DEEP_LINK)
    await boot(v1, MENU)
    await expectOwedAndPresented(v1, oldDocId)
  })

  it('a debt left through the menu is counted and presented by a session opened by a deep link', async () => {
    const v1 = versionGraph()
    const { oldDocId } = await createOffline(v1, MENU)
    // The menu session left a pointer to the namespace its journals are in.
    expect(await workspaceKvStore('default/current').get(ALIAS_DURABILITY_POINTER_KEY)).toBe('default/V1')
    expect(await persistedLedgerIds('default/V1')).toEqual(expect.arrayContaining([v1.shard.documentId, oldDocId]))
    await boot(v1, DEEP_LINK)
    await expectOwedAndPresented(v1, oldDocId)
  })

  it('before its resolution, a menu session is bound to nothing and reads no intent journal', async () => {
    const v1 = versionGraph()
    await boot(v1, MENU)
    expect(durabilityNamespaceFor(MENU)).toBe('default/V1')
    const { stopBridge, startBridge } = await import('./bridge')
    stopBridge()
    await settleWrites()
    resetStores()
    // The next session: its root resolution held open.
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const reads: string[] = []
    for (const namespace of ['default/current', 'default/V1']) {
      const store = workspaceKvStore(namespace)
      const get = store.get.bind(store)
      vi.spyOn(store, 'get').mockImplementation(async (key: string) => {
        reads.push(`${namespace}::${key}`)
        return get(key) as never
      })
    }
    setActiveWorkspaceRef(MENU)
    vi.spyOn(repoModule, 'getRootHandle').mockImplementation(async () => {
      await gate
      rememberResolvedWorkspace(MENU, { landscapeId: 'default', versionId: 'V1' }, { from: 'root-fetch', rootUrl: v1.root.url })
      return v1.root as any
    })
    const started = startBridge(MENU)
    await vi.waitFor(() => expect(reads.some((read) => read.endsWith(LEDGER_KEY))).toBe(true), { timeout: 5_000 })
    await settleWrites()
    // Not the previous session's binding (a stale one would take its marks).
    expect(durabilityNamespaceFor(MENU)).toBe('default/current')
    const registry = ENTITY_INTENT_JOURNAL_LAYOUTS[0]!.registryKey
    expect(reads.filter((read) => read.endsWith(`::${registry}`)), 'an intent journal was read before the resolution').toEqual([])
    release()
    await started
    await vi.waitFor(() => expect(reads).toContain(`default/V1::${registry}`), { timeout: 5_000 })
  })

  it('a menu session whose default moved carries the current sessions\' intents out of the old version', async () => {
    const v1 = versionGraph()
    await createOffline(v1, MENU)
    expect(await aliasRecords('default/V1'), 'the first session journaled nothing: VOID').toBeGreaterThan(0)
    const v2 = versionGraph()
    await boot(v2, MENU, 'V2')
    await settleWrites()
    await vi.waitFor(async () => expect(await aliasRecords('default/V1')).toBe(0), { timeout: 5_000 })
    expect(await aliasRecords('default/V2')).toBeGreaterThan(0)
  })

  it('a deep link\'s intent a menu session adopted stays in its version when the same page repoints to the next default (architect R2-1)', async () => {
    const v1 = versionGraph()
    await createOffline(v1, DEEP_LINK)
    await boot(v1, MENU)
    await settleWrites()
    const pinned = async (namespace: string) => (await workspaceKvStore(namespace).scanPrefix<unknown>(''))
      .flatMap(([, value]) => (Array.isArray(value) ? value : []))
      .filter((record) => (record as { pinnedWorkspaceKey?: unknown } | null)?.pinnedWorkspaceKey === 'default/V1').length
    await vi.waitFor(async () => expect(await pinned('default/V1'), 'the menu session adopted nothing: VOID').toBeGreaterThan(0), { timeout: 5_000 })
    const { stopBridge } = await import('./bridge')
    stopBridge()
    await settleWrites()
    resetStores()
    // The default moves on; the same page (same in-memory journals) opens it.
    const v2 = versionGraph()
    await boot(v2, MENU, 'V2')
    await settleWrites()
    await vi.waitFor(async () => expect(durabilityNamespaceFor(MENU)).toBe('default/V2'), { timeout: 5_000 })
    useModelStore.getState().addDiagram({
      name: 'Made on V2', type: 'context', objectIds: [], connectionIds: [], groupIds: [], layouts: {},
    } as any)
    await settleWrites()
    await vi.waitFor(async () => expect(await aliasRecords('default/V2'), 'nothing persisted on V2: VOID').toBeGreaterThan(0), { timeout: 5_000 })
    expect(await pinned('default/V2'), 'a V1 deep link\'s edit was carried into V2').toBe(0)
    expect(await pinned('default/V1')).toBeGreaterThan(0)
  })

  it('a deep link\'s debt in the version a menu session\'s cached root names is withheld, and stays withheld when the default moved (QA M13)', async () => {
    const v1 = versionGraph()
    const { oldDocId } = await createOffline(v1, DEEP_LINK)
    vi.spyOn(repoModule, 'cachedRootWorkspaceKey').mockReturnValue('default/V1')
    const v2 = versionGraph()
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const booted = boot(v2, MENU, 'V2', gate)
    const { activeDocumentShare } = repoModule
    await vi.waitFor(async () => expect(
      await activeDocumentShare.shareConfig.access(peer, oldDocId as DocumentId),
      'V1\'s debt is not withheld before the resolution',
    ).toBe(false), { timeout: 5_000 })
    release()
    await booted
    await settleWrites()
    expect(await activeDocumentShare.shareConfig.access(peer, oldDocId as DocumentId), 'V1\'s document reached V2\'s socket').toBe(false)
  })

  // Rolled back, the older build follows V1 to V2 without seeing the v5
  // records. Back on this build, they are taken from where it left them.
  it('a delete an older build left in V1 while it followed the default to V2 comes along with this one', async () => {
    await boot(versionGraph(), MENU, 'V1')
    await settleWrites()
    const legacy = workspaceKvStore('default/current')
    expect(await legacy.get(ALIAS_LEDGER_NAMESPACES_KEY), 'this build noted where its journals are').toEqual(['default/V1'])
    const { stopBridge } = await import('./bridge')
    stopBridge()
    await settleWrites()
    resetStores()
    const KEY = 'default/current'
    pendingEntityIntents.__forgetInMemoryForTest(KEY)
    await workspaceKvStore('default/V1').set('pending-entity-intents:v5:tab:gone', [{
      v: 5, workspaceKey: KEY, kind: 'object', op: 'delete', id: 'left-behind', origin: 'default/V1', tab: 'gone',
      revision: 1, recordedAt: 1_000, at: 1_000, outs: [], seen: { id: 'left-behind', type: 'system', name: 'Left behind' },
    }])
    await workspaceKvStore('default/V1').set('pending-entity-intents:v5:tabs', ['gone'])
    await legacy.set(ALIAS_DURABILITY_POINTER_KEY, 'default/V2')
    await boot(versionGraph(), MENU, 'V2')
    await vi.waitFor(() => expect(pendingEntityIntents.folded(KEY).map(({ op, id }) => [op, id])).toEqual([['delete', 'left-behind']]), { timeout: 5_000 })
    await vi.waitFor(async () => expect(await legacy.get(ALIAS_LEDGER_NAMESPACES_KEY)).toEqual(['default/V2']), { timeout: 5_000 })
    pendingEntityIntents.__forgetInMemoryForTest(KEY)
  })

  it('an untagged entry in an earlier version\'s ledger is withheld as that version\'s, not presented as the resolved one\'s (QA M19)', async () => {
    const authored = repo.create<{ value: string }>({ value: 'old build, deep link to V1' })
    await workspaceKvStore('default/V1').set(LEDGER_KEY, [{ documentId: authored.documentId, heads: [...getHeads(authored.doc() as never)] }])
    await workspaceKvStore('default/current').set(ALIAS_DURABILITY_POINTER_KEY, 'default/V1')
    const v2 = versionGraph()
    await boot(v2, MENU, 'V2')
    await settleWrites()
    const { activeDocumentShare } = repoModule
    expect(await activeDocumentShare.shareConfig.access(peer, authored.documentId), 'an old version\'s untagged entry was presented on V2').toBe(false)
  })

  it('an entry an older deep-link build left untagged is that version\'s, and leaves the key once acknowledged (F3)', async () => {
    const v1 = versionGraph()
    const authored = repo.create<{ value: string }>({ value: 'old build, deep link' })
    await workspaceKvStore('default/V1').set(LEDGER_KEY, [{ documentId: authored.documentId, heads: [...getHeads(authored.doc() as never)] }])
    answerDurable()
    await boot(v1, DEEP_LINK)
    await vi.waitFor(async () => expect(await persistedLedgerIds('default/V1')).not.toContain(authored.documentId), { timeout: 10_000 })
    expect(await owed()).not.toContain(authored.documentId)
  })

  it('a ledger write keeps an entry another tab of the same version marked after this session read it (F1)', async () => {
    // A deep-link tab and a menu tab now share `default/V1`: one tab's write
    // must not erase the other's mark.
    const v1 = versionGraph()
    await boot(v1, MENU)
    await settleWrites()
    const other = repo.create<{ value: string }>({ value: 'marked by the deep-link tab' })
    const entry = { documentId: other.documentId, heads: [...getHeads(other.doc() as never)], workspace: 'default/V1' }
    await workspaceKvStore('default/V1').update<unknown[]>(LEDGER_KEY, (old) => [...(old ?? []), entry])
    // This session marks (and so writes the ledger) on its own.
    useModelStore.getState().addDiagram({
      name: 'Marked here', type: 'context', objectIds: [], connectionIds: [], groupIds: [], layouts: {},
    } as any)
    await settleWrites()
    await vi.waitFor(async () => expect((await persistedLedgerIds('default/V1')).length).toBeGreaterThan(1), { timeout: 5_000 })
    expect(await persistedLedgerIds('default/V1'), 'this session\'s write erased the other tab\'s mark').toContain(other.documentId)
  })

  it('a ledger write keeps the heads another tab of the same version marked on a document both owe (correctness R2-1)', async () => {
    const v1 = versionGraph()
    await boot(v1, MENU)
    useModelStore.getState().addDiagram({
      name: 'First', type: 'context', objectIds: [], connectionIds: [], groupIds: [], layouts: {},
    } as any)
    await settleWrites()
    const shardId = v1.shard.documentId as string
    await vi.waitFor(async () => expect(await persistedLedgerIds('default/V1')).toContain(shardId), { timeout: 5_000 })
    // The deep-link tab moved the shard's debt to heads this tab never held
    // (and is then killed before it writes again).
    const foreignHead = 'f'.repeat(64)
    await workspaceKvStore('default/V1').update<Array<{ documentId: string; heads: string[] }>>(LEDGER_KEY, (old) =>
      (old ?? []).map((entry) => (entry.documentId === shardId ? { ...entry, heads: [foreignHead] } : entry)))
    // This tab writes the ledger again, owing the shard at its own heads.
    useModelStore.getState().addDiagram({
      name: 'Second', type: 'context', objectIds: [], connectionIds: [], groupIds: [], layouts: {},
    } as any)
    await settleWrites()
    const ownHeads = [...getHeads(read(v1.shard) as never)]
    await vi.waitFor(async () => {
      const entries = await workspaceKvStore('default/V1').get<Array<{ documentId: string; heads: string[] }>>(LEDGER_KEY)
      const shard = (entries ?? []).find((entry) => entry.documentId === shardId)
      expect(shard?.heads, 'this tab\'s write moved the debt back to its own frontier: VOID unless it wrote').toEqual(expect.arrayContaining(ownHeads))
      expect(shard?.heads, 'the other tab\'s newer frontier left the ledger').toContain(foreignHead)
    }, { timeout: 5_000 })
  })

  it('while the journals move, the ledger is not counted read: no Synced, no replace over the target (QA M16)', async () => {
    const v1 = versionGraph()
    const authored = repo.create<{ value: string }>({ value: 'left by an older build' })
    await workspaceKvStore('default/current').set(LEDGER_KEY, [{ documentId: authored.documentId, heads: [...getHeads(authored.doc() as never)] }])
    // Hold the move's ledger write into the target.
    let release!: () => void
    const held = new Promise<void>((resolve) => { release = resolve })
    let reached!: () => void
    const atMove = new Promise<void>((resolve) => { reached = resolve })
    const target = workspaceKvStore('default/V1')
    const update = target.update.bind(target)
    vi.spyOn(target, 'update').mockImplementation(async (key: string, updater: (old: unknown) => unknown) => {
      if (key === LEDGER_KEY) { reached(); await held }
      return update(key, updater)
    })
    const booted = boot(v1, MENU)
    await atMove
    const debug = (window as unknown as { __bridgeDebug?: () => { durableLedgerHydrated: boolean } }).__bridgeDebug
    expect(debug, 'no debug accessor: VOID').toBeTypeOf('function')
    expect(debug!().durableLedgerHydrated, 'the ledger counts as read while it is being moved').toBe(false)
    release()
    await booted
    await vi.waitFor(() => expect(debug!().durableLedgerHydrated).toBe(true), { timeout: 5_000 })
    expect(await owed()).toContain(authored.documentId)
  })

  it('a ledger an older build left under default/current moves to the version it resolves to — once, without loss', async () => {
    const v1 = versionGraph()
    const authored = repo.create<{ value: string }>({ value: 'left by an older build' })
    const entry = { documentId: authored.documentId, heads: [...getHeads(authored.doc() as never)] }
    // And one an older build's session left for ANOTHER version (dormant).
    const elsewhere = repo.create<{ value: string }>({ value: 'version V0' })
    const elsewhereEntry = { documentId: elsewhere.documentId, heads: [...getHeads(elsewhere.doc() as never)], workspace: 'default/V0' }
    await workspaceKvStore('default/current').set(LEDGER_KEY, [entry, elsewhereEntry])

    await boot(v1, MENU)
    await vi.waitFor(async () => expect(await persistedLedgerIds('default/V1')).toContain(authored.documentId), { timeout: 5_000 })
    expect(await workspaceKvStore('default/current').get(LEDGER_KEY), 'the legacy key was not released').toBeUndefined()
    // V0's entry went to V0's namespace, and the next session withholds it.
    expect(await persistedLedgerIds('default/V0')).toEqual([elsewhere.documentId])
    await vi.waitFor(async () => expect(await workspaceKvStore('default/current').get(ALIAS_DURABILITY_HISTORY_KEY))
      .toEqual(expect.arrayContaining(['default/V1', 'default/V0'])), { timeout: 5_000 })
    expect(await owed()).toContain(authored.documentId)
    const { stopBridge } = await import('./bridge')
    stopBridge()
    await settleWrites()
    resetStores()

    // A deep link to that version now counts it too.
    await boot(v1, DEEP_LINK)
    await vi.waitFor(async () => expect(await owed()).toContain(authored.documentId), { timeout: 5_000 })
    expect(await persistedLedgerIds('default/V1')).toEqual([authored.documentId])
  })
})
