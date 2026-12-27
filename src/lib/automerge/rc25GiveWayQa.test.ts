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
 * A replayed edit gives way: scenarios (24/12/2026) through the REAL bridge
 * under boot-from-server (the fixture of rc15Triage.test.ts, copied): a
 * replayed edit gives way to a colleague's text that came before its write.
 * Each case was kept because it kills a mutant the author's tests let live, or
 * holds a rule they did not state.
 */

// @vitest-environment jsdom

/* eslint-disable @typescript-eslint/no-explicit-any */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as repoModule from './repo'
import { repo } from './repo'
import { entityIntentTabId, pendingEntityIntents } from './entityIntents'
import { OVERLAY_WRITE_HEAD_VERSION } from './overlayWriteHead'
import type { ModelMeta, RegistryShard, RootDoc } from './types'
import { setActiveWorkspaceRef, workspaceRefKey, type WorkspaceRef } from './workspace'
import {
  __resetResolvedWorkspacesForTest,
  __resetWorkspaceBindingFramesForTest,
  holdWorkspaceOn,
  rememberResolvedWorkspace,
} from './workspaceBinding'
import { createMemoryKvStore, workspaceKvStore, __setWorkspaceKvBaseForTest } from '../modelQuery/kvStore'
import { __setServerFetchForTest } from '../modelQuery/server'
import { useModelStore } from '../../stores/modelStore'
import { useAutomergeStatus } from '../../stores/automergeStatusStore'
import { loadRepointOverrides } from './repointOverrides'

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
const WITNESS = '/api/model/durability-witness'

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
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value))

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

/** The read model: `serverAnswers[path]`, 404 otherwise; every path asked
 * goes to `seen`; `status` forces a status; `onAsked` runs before answering. */
const serverAnswers = new Map<string, unknown>()
function readModel(o: {
  seen?: string[]
  status?: (path: string) => number | undefined
  onAsked?: (path: string) => void
} = {}): void {
  __setServerFetchForTest(async (url: string) => {
    const path = new URL(url, 'http://test.invalid').pathname
    o.seen?.push(path)
    o.onAsked?.(path)
    const forced = o.status?.(path)
    if (forced !== undefined) return new Response('{}', { status: forced })
    const body = serverAnswers.get(path)
    if (body === undefined) return new Response('{}', { status: 404 })
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
  })
}

const conn = (id: string, over: Record<string, unknown> = {}) => ({ id, fromId: 'o-x', toId: 'o-y', label: 'drawn', description: 'd', ...over })
const obj = (id: string, over: Record<string, unknown> = {}) => ({
  id, type: 'system', name: 'drawn', description: 'd', position: { x: 0, y: 0 }, size: { width: 200, height: 100 }, ...over,
})

async function journal(records: unknown[]): Promise<void> {
  pendingEntityIntents.__forgetInMemoryForTest(KEY)
  const { durabilityKvStore } = await import('./durabilityNamespace')
  // Only what the dead tab left: this page is another one.
  await durabilityKvStore().del(`pending-entity-intents:v5:tab:${entityIntentTabId}`)
  await durabilityKvStore().set('pending-entity-intents:v4:tab:dead-tab', records)
  await durabilityKvStore().set('pending-entity-intents:v4:tabs', ['dead-tab'])
}


describe('a replayed edit gives way, further scenarios', () => {
  beforeEach(async () => {
    const { __resetBootCachedRootFallbackForTest } = await import('./bridge')
    __resetBootCachedRootFallbackForTest()
    localStorage.clear()
    localStorage.setItem('maplespire:bootFromServer', 'true')
    localStorage.setItem('maplespire:serverReadModel', 'true')
    __setWorkspaceKvBaseForTest(createMemoryKvStore())
    setActiveWorkspaceRef(REF)
    reads.fetchDiagramRender.mockRejectedValue(new TypeError('Failed to fetch'))
    reads.fetchDiagramListPage.mockResolvedValue({ items: [], nextCursor: null, total: 0 })
    reads.fetchDiagramMeta.mockResolvedValue(undefined)
    serverAnswers.clear()
    readModel()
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
    repoModule.activeDocumentShare.beginSession('rc15 triage: next test')
    repoModule.activeDocumentShare.endSession()
    holdWorkspaceOn(null)
    __resetWorkspaceBindingFramesForTest()
    __resetResolvedWorkspacesForTest()
    __setWorkspaceKvBaseForTest(null)
    localStorage.clear()
    vi.restoreAllMocks()
  })


  type Kind = 'connection' | 'object'
  const KINDS = ['connection', 'object'] as const
  const nap = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
  const nameOf = (kind: Kind) => (kind === 'connection' ? 'label' : 'name')
  const secondOf = (kind: Kind) => (kind === 'connection' ? 'technology' : 'shortDescription')
  const plainOf = (kind: Kind, id: string, over: Record<string, unknown> = {}) => (kind === 'connection' ? conn(id, over) : obj(id, over)) as Record<string, any>

  /** One page with journaled edits, writes paused until `go()`. */
  async function page(tag: string, edits: Array<{ kind: Kind; fields: Record<string, unknown>; base?: Record<string, unknown>; carried?: boolean }>, o: {
    graph?: Graph & { oldObject?: any; oldConnection?: any }; prepare?: (g: Graph, ids: string[]) => void; paused?: boolean; server?: 'witness' | 'none'
  } = {}) {
    const v1 = o.graph ?? versionGraph()
    const ids = edits.map((e, i) => `${e.kind === 'connection' ? 'k' : 'o'}-qa-${tag}-${i}`)
    const seen = edits.map((e, i) => plainOf(e.kind, ids[i], e.base))
    await journal(edits.map((e, i) => ({
      workspaceKey: KEY, revision: i + 1, recordedAt: 1_000, kind: e.kind, op: 'upsert', id: ids[i],
      snapshot: { ...seen[i], ...e.fields }, baseline: seen[i], typed: Object.keys(e.fields),
      ...(e.carried === false ? {} : { carried: true, carriedTyped: Object.keys(e.fields) }),
    })))
    const witness = (over: Record<string, Record<string, unknown>> = {}) => {
      const pick = (kind: Kind) => Object.fromEntries(edits.flatMap((e, i) => (e.kind === kind ? [[ids[i], { ...clone(seen[i]), ...over[ids[i]] }]] : [])))
      serverAnswers.set(WITNESS, {
        landscapeId: 'default', versionId: 'V1', absenceProvable: true,
        objects: { 'o-x': obj('o-x'), 'o-y': obj('o-y'), ...pick('object') }, connections: pick('connection'), batches: {},
      })
    }
    if (o.server !== 'none') witness()
    o.prepare?.(v1, ids)
    const bridge = await import('./bridge')
    const { getModelQuery } = await import('../modelQuery')
    await boot(v1)
    const paused = o.paused !== false
    if (paused) bridge.__pauseWritesAsByHopForTest(true)
    const count = (kind: Kind) => edits.filter((e) => e.kind === kind).length
    const dbg = () => (window as any).__bridgeDebug?.()
    if (paused) {
      await vi.waitFor(() => expect([dbg()?.dirtyConn, dbg()?.dirtyObj], 'void-run guard: pending').toEqual([count('connection'), count('object')]), { timeout: 8_000 })
      await settleWrites()
    }
    const handle = (kind: Kind): any => (kind === 'connection' ? v1.connectionHead : v1.objectHead)
    const coll = (kind: Kind) => (kind === 'connection' ? 'connections' : 'objects')
    const at = (i: number) => ({ kind: edits[i].kind, id: ids[i] })
    const self = {
      v1, ids, seen, bridge, witness, dbg,
      doc: (i: number) => read(handle(at(i).kind))[coll(at(i).kind)][ids[i]] as Record<string, any> | undefined,
      /** A colleague's whole entry arrives in the head (or in `into`). */
      arrive: async (i: number, over: Record<string, unknown>, into?: any) => {
        const { kind, id } = at(i)
        const entry: Record<string, unknown> = { ...clone(seen[i]), ...over }
        for (const key of Object.keys(entry)) if (entry[key] === undefined) delete entry[key]
        ;(into ?? handle(kind)).change((doc: any) => { doc[coll(kind)][id] = entry })
        await settleWrites()
      },
      seed: async (i: number, over: Record<string, unknown> = {}) => {
        const { kind, id } = at(i)
        const copy = { ...clone(seen[i]), ...over }
        serverAnswers.set(`/api/model/${kind}/${id}`, kind === 'connection' ? { connection: copy } : { object: copy })
        const found: any = kind === 'connection' ? await getModelQuery().connection(id) : await getModelQuery().object(id)
        // Out of the store first: a seed of a resident id does nothing.
        useModelStore.setState(kind === 'connection'
          ? { selectedItems: [], connections: useModelStore.getState().connections.filter((c) => c.id !== id) } as any
          : { selectedItems: [], objects: useModelStore.getState().objects.filter((c) => c.id !== id) } as any)
        await settleWrites()
        if (kind === 'connection') bridge.seedConnectionForEdit(found)
        else bridge.seedObjectForEdit(found)
        await settleWrites()
      },
      type: async (i: number, over: Record<string, unknown>) => {
        const { kind, id } = at(i)
        useModelStore.setState({ selectedItems: [{ type: kind, id }] } as any)
        if (kind === 'connection') useModelStore.getState().updateConnection(id, over as any)
        else useModelStore.getState().updateObject(id, over as any)
      },
      go: async () => {
        bridge.__pauseWritesAsByHopForTest(false)
        for (const kind of [...new Set(edits.map((e) => e.kind))]) {
          const other = `${kind === 'connection' ? 'k' : 'o'}-qa-${tag}-other`
          const value = plainOf(kind, other)
          if (kind === 'connection') { bridge.seedConnectionForEdit(value as any); useModelStore.setState({ selectedItems: [{ type: kind, id: other }] } as any); useModelStore.getState().updateConnection(other, { label: 'other edited' } as any) }
          else { bridge.seedObjectForEdit(value as any); useModelStore.setState({ selectedItems: [{ type: kind, id: other }] } as any); useModelStore.getState().updateObject(other, { name: 'other edited' } as any) }
          await vi.waitFor(() => expect(read(handle(kind))[coll(kind)][other]?.[nameOf(kind)], 'void-run guard: a write pass ran').toBe('other edited'), { timeout: 8_000 })
        }
        await settleWrites()
        await nap(400)
        await settleWrites()
      },
      rows: async (i: number) => (await loadRepointOverrides(workspaceKvStore())).filter((row) => row.entityId === ids[i])
        .map((row) => [row.path[2], row.lateValue, row.currentValueAtForward]),
      screen: (i: number) => (((at(i).kind === 'connection' ? useModelStore.getState().connections : useModelStore.getState().objects) as any[]).find((e) => e.id === ids[i])),
      index: async (i: number) => {
        const { kind, id } = at(i)
        serverAnswers.delete(`/api/model/${kind}/${id}`)
        return (kind === 'connection' ? await getModelQuery().connection(id) : await getModelQuery().object(id)) as any
      },
      owed: (i: number) => pendingEntityIntents.serialize(KEY).filter((r: any) => r.id === ids[i] && r.op === 'upsert')
        .flatMap((r: any) => Object.keys(r.texts ?? {}).filter((field) => !r.offered?.[field] && !(r.outs ?? []).some((out: any) => out.fields[field]))),
      dirty: () => (dbg().dirtyConn as number) + (dbg().dirtyObj as number),
    }
    return self
  }

  it.each(KINDS)('ordinary offline session (%s), no colleague, three seeds of the server copy: hers written, no row', async (kind) => {
    const f = nameOf(kind)
    const p = await page('s0', [{ kind, fields: { [f]: 'hers' }, carried: false }])
    await p.seed(0); await p.seed(0, { description: 'folded' }); await p.seed(0)
    await p.go()
    expect({ doc: p.doc(0)?.[f], rows: await p.rows(0), dirty: p.dirty(), screen: p.screen(0)?.[f], index: (await p.index(0))?.[f] })
      .toEqual({ doc: 'hers', rows: [], dirty: 0, screen: 'hers', index: 'hers' })
  }, 40_000)

  it.each(KINDS.flatMap((kind) => (['seed', 'overlay'] as const).map((by) => [kind, by] as const)))('two replayed fields (%s), one contradicted by the %s: the other is written, one row', async (kind, by) => {
    const [f, g] = [nameOf(kind), secondOf(kind)]
    const p = await page(`s1-${by}`, [{ kind, fields: { [f]: 'hers', [g]: 'hers 2' } }])
    if (by === 'seed') await p.seed(0, { [f]: 'his' }); else await p.arrive(0, { [f]: 'his' })
    await p.go()
    expect({ doc: [p.doc(0)?.[f], p.doc(0)?.[g]], rows: await p.rows(0), dirty: p.dirty(), index: (await p.index(0))?.[f], owed: p.owed(0) })
      .toEqual({ doc: ['his', 'hers 2'], rows: [[f, 'hers', 'his']], dirty: 0, index: 'his', owed: [] })
  }, 40_000)

  it.each(KINDS.flatMap((kind) => (['seed', 'overlay'] as const).map((by) => [kind, by] as const)))('contradicted (%s, %s), then the connection drops and comes back twice, then a second boot: one row, his text', async (kind, by) => {
    const f = nameOf(kind)
    const p = await page(`s6-${by}`, [{ kind, fields: { [f]: 'hers' } }])
    if (by === 'seed') await p.seed(0, { [f]: 'his' }); else await p.arrive(0, { [f]: 'his' })
    await p.go()
    const one = [[f, 'hers', 'his']]
    expect(await p.rows(0), 'the row').toEqual(one)
    for (let i = 0; i < 2; i++) {
      window.dispatchEvent(new Event('offline')); await settleWrites()
      window.dispatchEvent(new Event('online')); await settleWrites()
    }
    expect(await p.rows(0), 'after two reconnections').toEqual(one)
    p.bridge.stopBridge()
    await settleWrites()
    resetStores()
    pendingEntityIntents.__forgetInMemoryForTest(KEY)
    await boot(p.v1)
    await settleWrites(); await nap(800); await settleWrites()
    expect({ rows: await p.rows(0), doc: p.doc(0)?.[f], dirty: p.dirty() }).toEqual({ rows: one, doc: by === 'seed' ? undefined : 'his', dirty: 0 })
  }, 60_000)

  /** Any edit of another entity, the selection given. */
  async function tick(p: any, kind: Kind, tag: string, text: string, selected?: string) {
    const other = `${kind === 'connection' ? 'k' : 'o'}-qa-${tag}-tick`
    const s = useModelStore.getState()
    const has = ((kind === 'connection' ? s.connections : s.objects) as any[]).some((e) => e.id === other)
    if (!has) { if (kind === 'connection') p.bridge.seedConnectionForEdit(plainOf(kind, other)); else p.bridge.seedObjectForEdit(plainOf(kind, other)) }
    if (selected !== undefined) useModelStore.setState({ selectedItems: [{ type: kind, id: selected || other }] } as any)
    await settleWrites()
    if (kind === 'connection') useModelStore.getState().updateConnection(other, { label: text } as any)
    else useModelStore.getState().updateObject(other, { name: text } as any)
    await settleWrites(); await nap(300); await settleWrites()
    const docs = kind === 'connection' ? read(p.v1.connectionHead).connections : read(p.v1.objectHead).objects
    expect(docs[other]?.[nameOf(kind)], 'void-run guard: the tick was written').toBe(text)
  }

  it.each(KINDS)('(%s) gave way by a seed, still selected, another entity typed: his text is not written as hers', async (kind) => {
    const f = nameOf(kind)
    const p = await page('s17', [{ kind, fields: { [f]: 'hers' } }])
    await p.seed(0, { [f]: 'his' })
    useModelStore.setState({ selectedItems: [{ type: kind, id: p.ids[0] }] } as any)
    p.bridge.__pauseWritesAsByHopForTest(false)
    await tick(p, kind, 's17', 't1', p.ids[0])
    expect(await p.rows(0), 'void-run guard: gave way').toHaveLength(1)
    await tick(p, kind, 's17', 't2', p.ids[0])
    expect({ doc: p.doc(0), screen: p.screen(0)?.[f], rows: (await p.rows(0)).length, owed: p.owed(0) }).toEqual({ doc: undefined, screen: 'his', rows: 1, owed: [] })
  }, 40_000)

  it.each(KINDS)('(%s) gave way by a seed, closed and opened again: his text on screen', async (kind) => {
    const f = nameOf(kind)
    const p = await page('s18', [{ kind, fields: { [f]: 'hers' } }])
    await p.seed(0, { [f]: 'his' })
    await p.go()
    await p.seed(0, { [f]: 'his' })
    expect({ screen: p.screen(0)?.[f], rows: (await p.rows(0)).length, dirty: p.dirty() }).toEqual({ screen: 'his', rows: 1, dirty: 0 })
  }, 40_000)

  it.each(KINDS)('(%s) gave way to his, he writes his 2, the entry is folded, the server still answers his: his 2 on screen', async (kind) => {
    const f = nameOf(kind)
    const p = await page('s19', [{ kind, fields: { [f]: 'hers' } }])
    await p.arrive(0, { [f]: 'his' })
    await p.go()
    await p.arrive(0, { [f]: 'his 2' })
    const h = (kind === 'connection' ? p.v1.connectionHead : p.v1.objectHead) as any
    h.change((doc: any) => { delete doc[kind === 'connection' ? 'connections' : 'objects'][p.ids[0]] })
    await settleWrites()
    await p.seed(0, { [f]: 'his' })
    expect(p.screen(0)?.[f]).toBe('his 2')
  }, 40_000)

  it.each(KINDS)('(%s) carried, gave way, his by the overlay, then folded: the description put back shows', async (kind) => {
    const f = nameOf(kind)
    const id = `${kind === 'connection' ? 'k' : 'o'}-qa-s21-0`
    const p = await page('s21', [{ kind, fields: { [f]: 'hers' } }], { prepare: () => {
      const entity = plainOf(kind, id, { description: 'new version' })
      serverAnswers.set(WITNESS, { landscapeId: 'default', versionId: 'V1', absenceProvable: true, batches: {},
        objects: { 'o-x': obj('o-x'), 'o-y': obj('o-y'), ...(kind === 'object' ? { [id]: entity } : {}) }, connections: kind === 'connection' ? { [id]: entity } : {} })
    } })
    await p.arrive(0, { [f]: 'his', description: 'new version' })
    await p.go()
    expect(await p.rows(0), 'void-run guard: gave way').toHaveLength(1)
    const h = (kind === 'connection' ? p.v1.connectionHead : p.v1.objectHead) as any
    h.change((doc: any) => { delete doc[kind === 'connection' ? 'connections' : 'objects'][p.ids[0]] })
    await settleWrites()
    await p.seed(0, { [f]: 'his', description: 'd' })
    expect({ d: p.screen(0)?.description, name: p.screen(0)?.[f] }).toEqual({ d: 'd', name: 'his' })
  }, 40_000)

  it.each(KINDS)('(%s) two closed tabs: T1 in the document and not confirmed, T2 typed without seeing it: T2 written once, no row, no loop', async (kind) => {
    const f = nameOf(kind)
    const id = `${kind === 'connection' ? 'k' : 'o'}-qa-s23`
    const v1 = versionGraph()
    const h = (kind === 'connection' ? v1.connectionHead : v1.objectHead) as any
    h.change((doc: any) => { doc[kind === 'connection' ? 'connections' : 'objects'][id] = plainOf(kind, id, { [f]: 'T1' }); doc.writeBatchIds = ['b-t1'] })
    const { durabilityKvStore } = await import('./durabilityNamespace')
    const record = (text: string, revision: number, recordedAt: number, more = {}) => ({
      workspaceKey: KEY, revision, recordedAt, kind, op: 'upsert', id, snapshot: plainOf(kind, id, { [f]: text }), baseline: plainOf(kind, id), typed: [f], ...more })
    await journal([record('T1', 1, 1_000, { writtenInBatchId: 'b-t1', writtenInWorkspace: 'default/V1' })])
    await durabilityKvStore().set('pending-entity-intents:v4:tab:dead-2', [record('T2', 1, 2_000)])
    await durabilityKvStore().set('pending-entity-intents:v4:tabs', ['dead-tab', 'dead-2'])
    const asked: string[] = []
    readModel({ seen: asked })
    await boot(v1)
    await nap(3_000)
    const rows = (await loadRepointOverrides(workspaceKvStore())).filter((row) => row.entityId === id).length
    const doc = read(h)[kind === 'connection' ? 'connections' : 'objects'][id]?.[f]
    expect({ doc, rows, asked: asked.filter((path) => path === WITNESS).length < 6 }).toEqual({ doc: 'T2', rows: 0, asked: true })
  }, 40_000)

  it.each(KINDS)('(%s) gave way by a seed while the witness fails: still owed and counted, and the row comes at the next reconnection of the transport', async (kind) => {
    const f = nameOf(kind)
    const p = await page('s24', [{ kind, fields: { [f]: 'hers' } }])
    await p.seed(0, { [f]: 'his' })
    serverAnswers.clear()
    await p.go()
    const before = { rows: (await p.rows(0)).length, owed: p.owed(0), badge: pendingEntityIntents.pendingCount(KEY), screen: p.screen(0)?.[f] }
    p.witness({ [p.ids[0]]: { [f]: 'his' } })
    await nap(2_000)
    const waited = (await p.rows(0)).length
    repo.networkSubsystem.emit('peer-disconnected', { peerId: 'server' as any })
    await settleWrites()
    repo.networkSubsystem.emit('message', { type: 'sync', senderId: 'server', targetId: repo.peerId, documentId: 'none', data: new Uint8Array() } as any)
    await nap(1_000); await settleWrites()
    expect({ before, waited, rows: await p.rows(0), badge: pendingEntityIntents.pendingCount(KEY) })
      .toEqual({ before: { rows: 0, owed: [f], badge: 1, screen: 'his' }, waited: 0, rows: [[f, 'hers', 'his']], badge: 0 })
  }, 40_000)
})
