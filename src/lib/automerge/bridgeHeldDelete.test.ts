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
 * The REAL bridge under boot-from-server: an object deleted
 * while the default version moves, carried into V2, against what the server
 * says leads to it. Pins the bridge's own wiring of the incident lists, the
 * origin read and the click port (call-site mutants), which
 * the pure helpers' tests (`heldDeleteIncident.test.ts`) cannot see.
 * Same fixture shape as `bridgeRepointCarryQa.test.ts`.
 */

// @vitest-environment jsdom

/* eslint-disable @typescript-eslint/no-explicit-any */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PeerId } from '@automerge/automerge-repo'
import * as repoModule from './repo'
import { repo } from './repo'
import * as durableSync from './durableSync'
import { pendingEntityIntents } from './entityIntents'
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
import { heldDeleteOf } from './epochOverrides'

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
  const root = repo.create<RootDoc>({ modelUrl: '', modelMetaUrl: meta.url, shardUrls: [shard.url] } as unknown as RootDoc)
  return { root, meta, shard, objectHead, connectionHead }
}
type Graph = ReturnType<typeof versionGraph>

const read = (handle: { doc(): unknown }) => handle.doc() as any
const intentOf = (kind: string, id: string) =>
  pendingEntityIntents.folded(KEY).find((intent) => intent.kind === kind && intent.id === id)

async function boot(graph: Graph, versionId: string) {
  vi.spyOn(repoModule, 'getRootHandle').mockImplementation(async () => {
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

/** What the witness answers, per version and per call. */
interface Server {
  /** V2's projection holds this proof; false: a projector behind. */
  targetProvable: boolean
  /** V1's answer to the origin read: answered, never, or failing. */
  origin: 'answers' | 'never' | 'fails'
  /** Called once the origin read has been asked (to move the session on). */
  onOrigin?: (inV2: any[]) => void
  /** Overrides V2's list for X at the click (what the server says then). */
  clickList?: () => any[] | null
  clickProvable?: boolean
}

const incidentIn = (graph: Graph, objectId: string) =>
  Object.values(read(graph.connectionHead).connections as Record<string, any>)
    .filter((c) => c.fromId === objectId || c.toId === objectId)
    .map((c) => JSON.parse(JSON.stringify(c)))

/**
 * Marie, in V1: X, Y, Z, her connection Y→X and a witness Y→Z, all landed.
 * The default moves to V2 (a copy), where Paul may have drawn Z→X; during the
 * wait she deletes X. Returns once the replay has decided in V2.
 */
async function deleteCarried(paulInV2: boolean, server: Server) {
  localStorage.setItem('maplespire:serverReadModel', 'true')
  const v1 = versionGraph()
  const v2 = versionGraph()
  await boot(v1, 'V1')
  const add = (name: string) => useModelStore.getState().addObject({
    type: 'system', name, position: { x: 0, y: 0 }, size: { width: 200, height: 100 },
  } as any)
  const [x, y, z] = ['X', 'Y', 'Z'].map(add)
  const mine = useModelStore.getState().addConnection({ fromId: y, toId: x, label: 'mine' } as any)
  const witness = useModelStore.getState().addConnection({ fromId: y, toId: z, label: 'witness' } as any)
  await vi.waitFor(() => expect(intentOf('connection', witness)?.sent?.workspace).toBe('default/V1'), { timeout: 5_000 })
  await vi.waitFor(() => expect(read(v1.connectionHead).connections[mine], 'landed in V1').toBeTruthy(), { timeout: 5_000 })
  pendingEntityIntents.releaseSent(KEY, 'default/V1', () => true)
  const copy = (from: any) => JSON.parse(JSON.stringify(from))
  v2.objectHead.change((doc: any) => { for (const id of [x, y, z]) doc.objects[id] = copy(read(v1.objectHead).objects[id]) })
  v2.connectionHead.change((doc: any) => { for (const id of [mine, witness]) doc.connections[id] = copy(read(v1.connectionHead).connections[id]) })
  const paul = 'paul-z-x'
  if (paulInV2) v2.connectionHead.change((doc: any) => { doc.connections[paul] = { id: paul, fromId: z, toId: x, label: 'Paul’s', type: 'solid' } })

  const asked: Array<{ versionId: string; incidentOf: string[] }> = []
  let clicking = false
  const { __setServerFetchForTest } = await import('../modelQuery/server')
  __setServerFetchForTest(async (url, init) => {
    const parsed = new URL(String(url), 'http://x')
    // The review reads an entity off the window (X sits on no diagram here)
    // from the read model: V2's, as the tab now edits it.
    const single = /^\/api\/model\/(object|connection)\/([^/]+)$/.exec(parsed.pathname)
    if (single) {
      const [, kind, id] = single
      const entity = kind === 'object' ? read(v2.objectHead).objects[decodeURIComponent(id)] : read(v2.connectionHead).connections[decodeURIComponent(id)]
      return entity ? new Response(JSON.stringify({ [kind]: copy(entity) })) : new Response('{}', { status: 404 })
    }
    if (parsed.pathname !== '/api/model/durability-witness') throw new TypeError('Failed to fetch')
    const versionId = parsed.searchParams.get('versionId') ?? ''
    const body = JSON.parse(String(init?.body)) as { objects: string[]; connections: string[]; incidentOf?: string[] }
    const incidentOf = body.incidentOf ?? []
    asked.push({ versionId, incidentOf })
    const graph = versionId === 'V1' ? v1 : v2
    if (versionId === 'V1' && incidentOf.length > 0) {
      server.onOrigin?.(incidentIn(v2, x))
      if (server.origin === 'never') return new Promise<Response>(() => undefined)
      if (server.origin === 'fails') throw new TypeError('Failed to fetch')
    }
    const objects = Object.fromEntries(body.objects.filter((id) => read(graph.objectHead).objects[id]).map((id) => [id, copy(read(graph.objectHead).objects[id])]))
    const connections = Object.fromEntries(body.connections.filter((id) => read(graph.connectionHead).connections[id]).map((id) => [id, copy(read(graph.connectionHead).connections[id])]))
    const incident = Object.fromEntries(incidentOf.map((id) => [id,
      clicking && versionId === 'V2' && server.clickList ? server.clickList() : incidentIn(graph, id)]))
    const absenceProvable = versionId === 'V1' ? true : clicking ? server.clickProvable ?? true : server.targetProvable
    return new Response(JSON.stringify({ landscapeId: 'default', versionId, absenceProvable, objects, connections, batches: {}, incident }))
  })

  let answer: (versionId: string) => void = () => undefined
  vi.spyOn(repoModule, 'askCurrentVersion').mockImplementation(() => new Promise((resolve) => { answer = resolve }))
  vi.spyOn(repoModule, 'getRootHandle').mockImplementation(async () => {
    rememberResolvedWorkspace(REF, { landscapeId: 'default', versionId: 'V2' }, { from: 'root-fetch', rootUrl: v2.root.url })
    return v2.root as any
  })
  vi.spyOn(repoModule, 'findModelMetaHandle').mockResolvedValue(v2.meta as any)
  vi.spyOn(repoModule, 'getRegistryShardHandles').mockResolvedValue([v2.shard] as any)
  vi.spyOn(repo, 'peers', 'get').mockReturnValue([peer])
  vi.spyOn(durableSync, 'acknowledgeDurableDocumentHeads').mockRejectedValue(new TypeError('Failed to fetch'))
  noteWorkspaceBinding({ landscapeId: 'default', versionId: 'V2' }, {})
  useModelStore.getState().deleteObject(x)
  expect(intentOf('object', x)?.op, 'void-run guard: the delete is journaled').toBe('delete')
  answer('V2')
  return { v1, v2, x, y, z, mine, witness, paul, asked, setClicking: (on: boolean) => { clicking = on } }
}

const v2Deleted = (v2: Graph, id: string) => (read(v2.meta).deletedObjectIds as string[]).includes(id)
const v2ConnectionGone = (v2: Graph, id: string) =>
  (read(v2.meta).deletedConnectionIds as string[]).includes(id) || !read(v2.connectionHead).connections[id]

async function heldRowFor(id: string) {
  const rows = await loadRepointOverrides(workspaceKvStore())
  return rows.find((row) => row.entityId === id && heldDeleteOf(row as any) !== null)
}

describe('the real bridge: a carried delete against the connections V2 holds', () => {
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
    const { __setServerFetchForTest } = await import('../modelQuery/server')
    __setServerFetchForTest(null)
    stopBridge()
    repoModule.activeDocumentShare.beginSession('rc12: next test')
    repoModule.activeDocumentShare.endSession()
    holdWorkspaceOn(null)
    __resetWorkspaceBindingFramesForTest()
    __resetResolvedWorkspacesForTest()
    __setWorkspaceKvBaseForTest(null)
    localStorage.clear()
    vi.restoreAllMocks()
  })

  it('only connections she saw (her own Y→X): applied with them, no row', async () => {
    const { v2, x, mine, asked } = await deleteCarried(false, { targetProvable: true, origin: 'answers' })
    await vi.waitFor(() => expect(v2Deleted(v2, x), 'X deleted in V2').toBe(true), { timeout: 12_000 })
    expect(v2ConnectionGone(v2, mine), 'her connection goes with X').toBe(true)
    expect(asked.some((call) => call.versionId === 'V1' && call.incidentOf.includes(x)), 'the origin V1 was read').toBe(true)
    expect(await heldRowFor(x)).toBeUndefined()
  }, 30_000)

  // Browser, « delete », 2026-12-24: opening V2, `reconcileTags` gives the
  // connection on screen empty tags. That write waited beside the replay, and
  // put the connection back into V2 after its delete.
  it('her connection, on screen in V2 and given empty tags during the replay, still goes with X', async () => {
    const { seedConnectionForEdit } = await import('./bridge')
    let shown: Record<string, unknown> | undefined
    const { v2, x, mine } = await deleteCarried(false, {
      targetProvable: true, origin: 'answers',
      onOrigin: ([connection]) => {
        if (shown) return
        seedConnectionForEdit(connection)
        useModelStore.getState().reconcileTags()
        shown = useModelStore.getState().connections.find((c) => c.id === connection.id) as unknown as Record<string, unknown>
      },
    })
    await vi.waitFor(() => expect(v2Deleted(v2, x), 'X deleted in V2').toBe(true), { timeout: 12_000 })
    await settleWrites()
    await settleWrites()
    expect(shown?.tagOrder, 'void-run guard: the store filled the tags in').toEqual([])
    expect(read(v2.connectionHead).connections[mine], 'not written again after its delete').toBeUndefined()
    expect(read(v2.meta).deletedConnectionIds).toContain(mine)
    expect(await heldRowFor(x)).toBeUndefined()
  }, 30_000)

  // Correction review, 2026-12-24: the tombstones' document, unchanged, is
  // saved before the overlay. It was taken for the proof of the text.
  it('the name typed in an object just made is proved by the document that has it', async () => {
    const graph = versionGraph()
    await boot(graph, 'V1')
    vi.spyOn(durableSync, 'acknowledgeDurableDocumentHeads').mockRejectedValue(new TypeError('Failed to fetch'))
    const id = useModelStore.getState().addObject({
      type: 'system', name: 'New', position: { x: 0, y: 0 }, size: { width: 200, height: 100 },
    } as any)
    await vi.waitFor(() => expect(read(graph.objectHead).objects[id]?.name).toBe('New'), { timeout: 5_000 })
    await settleWrites()
    const flush = repo.flush.bind(repo)
    let release = () => {}
    const slow = new Promise<void>((resolve) => { release = resolve })
    vi.spyOn(repo, 'flush').mockImplementation(async (ids) => {
      if (!ids || ids.includes(graph.objectHead.documentId)) await slow
      return flush(ids)
    })
    // On no diagram, it left the store's window with its first write.
    const known = JSON.parse(JSON.stringify(read(graph.objectHead).objects[id]))
    useModelStore.setState((state) => ({ objects: [...state.objects.filter((o) => o.id !== id), known] }))
    useModelStore.getState().updateObject(id, { name: 'Marie' })
    await vi.waitFor(() => expect(read(graph.objectHead).objects[id]?.name).toBe('Marie'), { timeout: 5_000 })
    await settleWrites()
    const outputs = () => pendingEntityIntents.ledgers(KEY).ledger('object', id)!.texts.flatMap((record) => record.outs)
      .filter((out) => out.fields.name?.print === '"Marie"')
    expect(outputs(), 'the overlay is not saved yet').toMatchObject([{ state: 'written', carriers: [{ documentId: graph.objectHead.documentId }] }])
    release()
    await vi.waitFor(() => expect(outputs()).toMatchObject([{ state: 'sent', carriers: [{ documentId: graph.objectHead.documentId }] }]), { timeout: 5_000 })
  }, 30_000)

  it('Paul’s Z→X, drawn in V2 after the copy: held as a row, nothing deleted', async () => {
    const { v2, x, mine, paul } = await deleteCarried(true, { targetProvable: true, origin: 'answers' })
    await vi.waitFor(async () => expect(await heldRowFor(x), 'offered for review').toBeDefined(), { timeout: 12_000 })
    expect(v2Deleted(v2, x)).toBe(false)
    expect(read(v2.connectionHead).connections[paul]).toBeTruthy()
    expect(read(v2.connectionHead).connections[mine]).toBeTruthy()
  }, 30_000)

  it('V2’s projection cannot prove the list whole: deferred, no row, nothing deleted', async () => {
    const { v2, x, paul, asked } = await deleteCarried(true, { targetProvable: false, origin: 'answers' })
    await vi.waitFor(() => expect(asked.some((call) => call.versionId === 'V2' && call.incidentOf.includes(x)), 'asked').toBe(true), { timeout: 12_000 })
    await settleWrites()
    await settleWrites()
    expect(await heldRowFor(x), 'no row from an unproved list').toBeUndefined()
    expect(v2Deleted(v2, x)).toBe(false)
    expect(read(v2.connectionHead).connections[paul]).toBeTruthy()
    expect(intentOf('object', x)?.op, 'still journaled, counted by the badge').toBe('delete')
  }, 30_000)

  it('the origin never answers: after the deadline her own connection counts as unseen, so a row, never a hang', async () => {
    const { v2, x } = await deleteCarried(false, { targetProvable: true, origin: 'never' })
    await vi.waitFor(async () => expect(await heldRowFor(x), 'held, the safe direction').toBeDefined(), { timeout: 15_000 })
    expect(v2Deleted(v2, x)).toBe(false)
  }, 30_000)

  it('the session stops during the origin read: that pass plans nothing', async () => {
    const { stopBridge } = await import('./bridge')
    const { v2, x, asked } = await deleteCarried(true, { targetProvable: true, origin: 'answers', onOrigin: () => { stopBridge() } })
    await vi.waitFor(() => expect(asked.some((call) => call.versionId === 'V1'), 'the origin was asked').toBe(true), { timeout: 12_000 })
    await settleWrites()
    await settleWrites()
    expect(await heldRowFor(x), 'a stale pass records nothing').toBeUndefined()
    expect(v2Deleted(v2, x)).toBe(false)
  }, 30_000)

  describe('the click, through the port the bridge installs', () => {
    async function heldThenClick(server: Partial<Server>, before?: (ids: Awaited<ReturnType<typeof deleteCarried>>) => void | Promise<void>) {
      const ids = await deleteCarried(true, { targetProvable: true, origin: 'answers', ...server })
      await vi.waitFor(async () => expect(await heldRowFor(ids.x)).toBeDefined(), { timeout: 12_000 })
      const controller = await import('./epochOverridesController')
      await controller.refreshOverrides({ force: true })
      await vi.waitFor(() => expect(useEpochOverridesStore.getState().rows.some((row) => row.entityId === ids.x), 'offered').toBe(true), { timeout: 8_000 })
      const row = useEpochOverridesStore.getState().rows.find((r) => r.entityId === ids.x)!
      expect(controller.heldConnectionsShown(row).map((c) => c.id).sort(), 'the row names Paul’s and hers').toEqual([ids.mine, ids.paul].sort())
      await before?.(ids)
      ids.setClicking(true)
      // A re-apply is one recorded edit: it needs a diagram open (Marie's,
      // in the browser). X itself is on none, off the window.
      const diagramId = useModelStore.getState().addDiagram({
        name: 'Review', type: 'context', objectIds: [], connectionIds: [], groupIds: [], layouts: {},
      } as any)
      useModelStore.setState({ currentDiagramId: diagramId })
      await settleWrites()
      // V2's server is reachable again and confirms what it receives: a
      // re-apply resolves its rows only once its edit is durable.
      vi.spyOn(durableSync, 'acknowledgeDurableDocumentHeads').mockImplementation(async (documents) =>
        documents.map(({ documentId }) => ({ documentId, durable: true })))
      const result = await controller.reapplyChecked()
      expect(useEpochOverridesStore.getState().refusal, 'void-run guard: the click was not refused').toBeNull()
      expect(useEpochOverridesStore.getState().error, 'void-run guard: the click did not fail').toBeNull()
      await settleWrites()
      return { ...ids, row, result }
    }

    it('the list named is the list now: X and both connections go, in V2', async () => {
      const { v2, x, mine, paul, row, result } = await heldThenClick({})
      expect(result?.reapplied).toContain(row.id)
      await vi.waitFor(() => expect(v2Deleted(v2, x)).toBe(true), { timeout: 8_000 })
      expect(v2ConnectionGone(v2, paul), 'Paul’s goes with X, no orphan').toBe(true)
      expect(v2ConnectionGone(v2, mine)).toBe(true)
    }, 40_000)

    it('a projector behind at the click: pulled, nothing deleted', async () => {
      const { v2, x, paul, row, result } = await heldThenClick({ clickProvable: false })
      expect(result?.reapplied ?? []).not.toContain(row.id)
      expect(v2Deleted(v2, x)).toBe(false)
      expect(read(v2.connectionHead).connections[paul]).toBeTruthy()
    }, 40_000)

    it('a connection the server has not projected yet but this tab drew to X is in the list: pulled, named, nothing deleted', async () => {
      let drawn = ''
      // The server's list stays what it projected before the draw.
      let projected: any[] = []
      const { v2, x, row, result } = await heldThenClick({ clickList: () => projected }, async ({ z, x: target, v2: graph }) => {
        projected = incidentIn(graph, target)
        drawn = useModelStore.getState().addConnection({ fromId: z, toId: target, label: 'drawn here, not projected' } as any)
        await settleWrites()
        expect(read(graph.connectionHead).connections[drawn], 'void-run guard: in this tab’s overlay').toBeTruthy()
      })
      expect(result?.pulled, 'pulled by the check').toContain(row.id)
      expect(result?.reapplied ?? []).not.toContain(row.id)
      const controller = await import('./epochOverridesController')
      const now = useEpochOverridesStore.getState().rows.find((r) => r.id === row.id)!
      expect(controller.heldConnectionsNow(now).map((c) => c.id), 'named with the list as it is').toContain(drawn)
      expect(v2Deleted(v2, x)).toBe(false)
    }, 40_000)

    it('a connection this tab deleted, the server still lists and the row never named: not one, so X goes', async () => {
      const gone = { id: 'paul-second', fromId: '', toId: '', label: 'deleted here, still projected', type: 'solid' }
      let projected: any[] = []
      const { v2, x, paul, row, result } = await heldThenClick({ clickList: () => projected }, async ({ z, x: target, v2: graph }) => {
        Object.assign(gone, { fromId: z, toId: target })
        projected = [...incidentIn(graph, target), gone]
        const { tombstoneConnectionOffWindow } = await import('./bridge')
        tombstoneConnectionOffWindow(gone.id)
      })
      expect(result?.reapplied).toContain(row.id)
      await vi.waitFor(() => expect(v2Deleted(v2, x)).toBe(true), { timeout: 8_000 })
      expect(v2ConnectionGone(v2, paul), 'Paul’s goes with X, no orphan').toBe(true)
    }, 40_000)
  })
})
