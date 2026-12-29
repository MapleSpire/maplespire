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
 * scenarios of the QA review: a classic tab and the pages that follow
 * it, each a REAL page load (one module graph per tab) on one browser store
 * and one lock manager. `bridgeStaleContractDelete.test.ts` holds the cases of
 * a single page.
 */
// @vitest-environment jsdom
/* eslint-disable @typescript-eslint/no-explicit-any */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as A from '@automerge/automerge'
import { Repo, parseAutomergeUrl, type PeerId } from '@automerge/automerge-repo'

vi.mock('../api/http', async (importOriginal) => ({
  ...await importOriginal<typeof import('../api/http')>(),
  apiFetch: vi.fn(async () => { throw new TypeError('Failed to fetch') }),
}))
const REF = { landscapeId: 'default', versionId: 'current' }
const KEY = 'default/current'
const copy = (from: unknown) => (from === undefined ? undefined : JSON.parse(JSON.stringify(from)))
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** The browser: one KV store, one lock manager. */
class Kv {
  m: Map<string, unknown>
  constructor(m = new Map<string, unknown>()) { this.m = m }
  snapshot() { return new Kv(new Map([...this.m].map(([k, v]) => [k, structuredClone(v)]))) }
  get = async (k: string) => structuredClone(this.m.get(k)) as any
  getMany = async (ks: string[]) => ks.map((k) => structuredClone(this.m.get(k))) as any
  set = async (k: string, v: unknown) => { this.m.set(k, structuredClone(v)) }
  setMany = async (e: [string, unknown][]) => { for (const [k, v] of e) this.m.set(k, structuredClone(v)) }
  del = async (k: string) => { this.m.delete(k) }
  delMany = async (ks: string[]) => { for (const k of ks) this.m.delete(k) }
  update = async (k: string, f: (old: any) => any) => { this.m.set(k, structuredClone(f(structuredClone(this.m.get(k))))) }
  scanPrefix = async (p: string) => [...this.m].filter(([k]) => k.startsWith(p)).map(([k, v]) => [k, structuredClone(v)]) as any
  clear = async () => { this.m.clear() }
}
const locks = new Set<string>()
Object.defineProperty(globalThis.navigator, 'locks', {
  configurable: true,
  value: {
    request: async (name: string, options: unknown, run?: (lock: unknown) => unknown) => {
      const body = (typeof options === 'function' ? options : run) as (lock: unknown) => unknown
      locks.add(name)
      try { return await body({ name }) } finally { locks.delete(name) }
    },
    query: async () => ({ held: [...locks].map((name) => ({ name })), pending: [] }),
  },
})

type Role = 'root' | 'meta' | 'shard' | 'objects' | 'connections' | 'objectHead' | 'connectionHead'
interface World {
  urls: Record<Role, string>
  docs: Map<string, Uint8Array>
  server: { objects: any; connections: any; answers: boolean; proves: boolean; asked: number; durable: (id: string, heads: readonly string[]) => boolean; leftAside?: (id: string) => string[] | undefined; diagrams?: Record<string, unknown>; slow?: (signal?: AbortSignal) => Promise<void> }
}
const idOf = (url: string) => parseAutomergeUrl(url as any).documentId as string

function world(): World {
  const origin = new Repo({})
  const mk = (v: unknown) => origin.create<any>(v as any)
  const objects = mk({ objects: {} }); const connections = mk({ connections: {} })
  const objectHead = mk({ objects: {}, writeHeadVersion: 1 }); const connectionHead = mk({ connections: {}, writeHeadVersion: 1 })
  const meta = mk({
    objectShardUrls: [objects.url], connectionShardUrls: [connections.url],
    editsOverlayWriteHeadVersion: 1,
    editsObjectShardUrl: objectHead.url, editsObjectShardUrls: [objectHead.url],
    editsConnectionShardUrl: connectionHead.url, editsConnectionShardUrls: [connectionHead.url],
    groups: {}, domains: {}, tagSnapshots: {}, decisionRecords: {}, deletedObjectIds: [], deletedConnectionIds: [],
  })
  const shard = mk({ diagrams: {} })
  const root = mk({ modelUrl: '', modelMetaUrl: meta.url, shardUrls: [shard.url] })
  const handles = { root, meta, shard, objects, connections, objectHead, connectionHead }
  return {
    urls: Object.fromEntries(Object.entries(handles).map(([k, h]) => [k, h.url])) as unknown as World['urls'],
    docs: new Map(Object.values(handles).map((h) => [h.url as string, A.save(h.doc()!)])),
    server: { objects: {}, connections: {}, answers: true, proves: true, asked: 0, durable: () => true },
  }
}

const open: Array<{ close(): void }> = []
async function openTab(w: World, kv: Kv, booting?: (h: Record<Role, any>, store: any) => void) {
  vi.resetModules()
  const lockBefore = new Set(locks)
  const repoModule = await import('./repo')
  const { repo } = repoModule
  const own = await import('@automerge/automerge')
  const { useUIStore } = await import('../../stores/uiStore')
  const durableSync = await import('./durableSync')
  const { pendingEntityIntents } = await import('./entityIntents')
  const { setActiveWorkspaceRef } = await import('./workspace')
  const binding = await import('./workspaceBinding')
  const { __setWorkspaceKvBaseForTest, workspaceKvStore } = await import('../modelQuery/kvStore')
  const { useModelStore } = await import('../../stores/modelStore')
  const { useAutomergeStatus } = await import('../../stores/automergeStatusStore')
  const { loadRepointOverrides } = await import('./repointOverrides')
  const { __setServerFetchForTest } = await import('../modelQuery/server')
  const { undoHistory } = await import('../history/undoHistory')
  const bridge = await import('./bridge')
  bridge.__resetBootCachedRootFallbackForTest()
  __setWorkspaceKvBaseForTest(kv as any)
  setActiveWorkspaceRef(REF)
  const handles = new Map<string, any>()
  for (const [url, bytes] of w.docs) handles.set(url, repo.import(bytes, { docId: idOf(url) as any }))
  const h = Object.fromEntries(Object.entries(w.urls).map(([k, url]) => [k, handles.get(url)])) as Record<Role, any>
  vi.spyOn(repoModule, 'routeWorkspaceNetwork').mockResolvedValue(undefined)
  vi.spyOn(repoModule, 'cachedRootUrlFor').mockReturnValue(null)
  vi.spyOn(repoModule, 'lastAttemptedRootUrlFor').mockReturnValue(null)
  vi.spyOn(repoModule, 'getRootHandle').mockImplementation(async () => {
    binding.rememberResolvedWorkspace(REF, { landscapeId: 'default', versionId: 'V1' }, { from: 'root-fetch', rootUrl: h.root.url })
    return h.root
  })
  vi.spyOn(repoModule, 'findModelMetaHandle').mockResolvedValue(h.meta)
  vi.spyOn(repoModule, 'getRegistryShardHandles').mockResolvedValue([h.shard] as any)
  vi.spyOn(repoModule, 'getModelShardHandles').mockImplementation(async (urls: readonly string[]) => urls.map((url) => handles.get(url)) as any)
  vi.spyOn(repo, 'peers', 'get').mockReturnValue(['server-peer' as PeerId])
  // A promoted server stores apart what it is sent for a base document.
  const apart = (id: string) => copy(h.root.doc()).registrySummaryOnly === true && !w.server.leftAside
    && [w.urls.objects, w.urls.connections].some((url) => idOf(url) === id)
  vi.spyOn(durableSync, 'acknowledgeDurableDocumentHeads').mockImplementation((async (requests: any, options?: { signal?: AbortSignal }) => (await w.server.slow?.(options?.signal), requests).map((r: any) => ({
    documentId: r.documentId, durable: w.server.durable(r.documentId, r.heads), deletionsLeftAside: w.server.leftAside?.(r.documentId),
    storedApart: apart(r.documentId) && !w.server.durable(r.documentId, r.heads) ? true : undefined,
  }))) as any)
  __setServerFetchForTest(async (url: any, init: any) => {
    if (new URL(String(url), 'http://x').pathname !== '/api/model/durability-witness') throw new TypeError('Failed to fetch')
    w.server.asked += 1
    if (!w.server.answers) throw new TypeError('Failed to fetch')
    const body = JSON.parse(String(init?.body))
    const held = (from: any, ids: string[] = []) => Object.fromEntries(ids.filter((id) => from[id]).map((id) => [id, copy(from[id])]))
    return new Response(JSON.stringify({
      landscapeId: 'default', versionId: 'V1', absenceProvable: w.server.proves,
      objects: held(w.server.objects, body.objects), connections: held(w.server.connections, body.connections), batches: {}, incident: {},
    }))
  })
  const { __setDiagramMetaFetchForTest } = await import('../modelQuery/diagramMeta')
  __setDiagramMetaFetchForTest(async (url: any) => {
    if (!w.server.diagrams) throw new TypeError('Failed to fetch')
    const diagram = w.server.diagrams[new URL(String(url), 'http://x').searchParams.get('id')!]
    return new Response(JSON.stringify({ diagram }), { status: diagram ? 200 : 404 })
  })
  const unlink: Array<() => void> = []
  const started = bridge.startBridge(REF)
  booting?.(h, useModelStore)
  await started
  const mine = [...locks].filter((name) => !lockBefore.has(name))
  let closed = false
  const tab = {
    h, repo, handles, own, bridge, store: useModelStore, undoHistory, status: useAutomergeStatus, unlink,
    read: (k: Role) => copy(h[k].doc()),
    lists: () => { const m = copy(h.meta.doc()); return { objects: m.deletedObjectIds, connections: m.deletedConnectionIds } },
    owed: () => bridge.__pendingDurabilityCountForTest(),
    intent: (id: string) => pendingEntityIntents.folded(KEY).find((i: any) => i.id === id) as any,
    intents: () => copy(pendingEntityIntents.folded(KEY)) as any[],
    rows: async () => copy(await loadRepointOverrides(workspaceKvStore())) as any[],
    has: (id: string) => useModelStore.getState().objects.some((o) => o.id === id),
    add: (name: string) => useModelStore.getState().addObject({ type: 'system', name, position: { x: 0, y: 0 }, size: { width: 200, height: 100 } } as any),
    /** What this browser has on disk of its documents. */
    save: () => { for (const [url, handle] of handles) w.docs.set(url, A.save(handle.doc())) },
    /** The canvas is in view: the undo history records only there. */
    canvas: () => { useUIStore.setState({ currentView: 'diagram' } as any); useModelStore.setState({ currentDiagramId: 'canvas', workspaceReadOnly: false } as any) },
    close: () => {
      if (closed) return
      closed = true
      for (const off of unlink) off()
      bridge.stopBridge()
      for (const name of mine) locks.delete(name)
      __setServerFetchForTest(null)
    },
  }
  open.push(tab)
  return tab
}
type Tab = Awaited<ReturnType<typeof openTab>>

/** Two open tabs of one browser: every change crosses. */
function link(a: Tab, b: Tab) {
  for (const [url, ha] of a.handles) {
    const hb = b.handles.get(url)
    if (!hb) continue
    const pipe = (from: any, to: any) => {
      const run = () => {
        const [fromA, toA] = from === ha ? [a.own, b.own] : [b.own, a.own]
        const doc = from.doc()
        if (toA.hasHeads(to.doc(), fromA.getHeads(doc))) return
        const bytes = fromA.save(doc)
        to.update((d: any) => toA.loadIncremental(d, bytes))
      }
      const later = () => { queueMicrotask(run) }
      from.on('change', later)
      a.unlink.push(() => from.off('change', later)); b.unlink.push(() => from.off('change', later))
      run()
    }
    pipe(ha, hb); pipe(hb, ha)
  }
}
/** A colleague's change, made on the state given, arriving in this tab. */
const arrives = (handle: any, base: A.Doc<any>, edit: (doc: any) => void) =>
  handle.update((d: any) => A.merge(d, A.change(A.clone(base, { actor: 'ee'.repeat(16) }), edit)))
const promote = (tab: Tab) => {
  tab.h.root.change((d: any) => { d.registrySummaryOnly = true })
  expect(tab.status.getState().workspaceContractStale, 'void-run guard').toBe(true)
}
/** Classic tab with X, Y, Y→X, known to the server, nothing owed. */
async function classic(kv = new Kv()) {
  const w = world()
  const tab = await openTab(w, kv)
  expect(tab.bridge.isBootFromServerActive(), 'void-run guard: classic').toBe(false)
  const x = tab.add('X'); const y = tab.add('Y')
  const conn = tab.store.getState().addConnection({ fromId: y, toId: x, label: 'uses' } as any)
  await vi.waitFor(() => expect(tab.read('connections').connections[conn]).toBeTruthy(), { timeout: 5_000 })
  w.server.objects = tab.read('objects').objects; w.server.connections = tab.read('connections').connections
  await vi.waitFor(() => expect(tab.owed()).toBe(0), { timeout: 10_000 })
  tab.canvas()
  tab.save()
  return { w, kv, tab, x, y, conn }
}
/** The reload the banner asks for: a new page on the same store. */
async function reload(w: World, kv: Kv) {
  const tab = await openTab(w, kv)
  expect(tab.bridge.isBootFromServerActive(), 'void-run guard: summary boot').toBe(true)
  return tab
}

describe('a tab open through the promotion, then its reload', () => {
  beforeEach(() => {
    localStorage.clear(); localStorage.setItem('maplespire:bootFromServer', 'false')
    for (const level of ['error', 'warn', 'info'] as const) vi.spyOn(console, level).mockImplementation(() => undefined)
  })
  afterEach(() => { for (const tab of open.splice(0).reverse()) tab.close(); locks.clear(); vi.restoreAllMocks(); localStorage.clear() })

  describe('A. a reload in the middle', () => {
    it('A1 the list reached the disk, no acknowledgement: listed once, then released', async () => {
      const { w, kv, tab, x, conn } = await classic()
      w.server.durable = () => false
      promote(tab)
      tab.store.getState().deleteObject(x)
      await vi.waitFor(() => expect(tab.lists().objects).toEqual([x]), { timeout: 5_000 })
      await wait(100); tab.save(); const disk = kv.snapshot(); tab.close()
      const next = await reload(w, disk)
      await wait(2_500)
      expect(next.lists()).toEqual({ objects: [x], connections: [conn] })
      expect(next.owed(), 'nobody confirmed').toBeGreaterThan(0)
      w.server.durable = () => true; delete w.server.objects[x]; delete w.server.connections[conn]
      await vi.waitFor(() => { expect(next.intent(x)).toBeUndefined(); expect(next.owed()).toBe(0) }, { timeout: 15_000 })
      expect(next.lists().objects).toEqual([x])
    }, 60_000)

    it('A2 the tab is killed before the list reached the disk: the journal writes it', async () => {
      const { w, kv, tab, x, conn } = await classic()
      w.server.durable = () => false
      promote(tab)
      const root = A.save(tab.h.root.doc())
      tab.store.getState().deleteObject(x)
      await vi.waitFor(() => expect(tab.lists().objects).toEqual([x]), { timeout: 5_000 })
      await wait(100); const disk = kv.snapshot(); tab.close(); w.docs.set(w.urls.root, root)
      const next = await reload(w, disk)
      await vi.waitFor(() => expect(next.lists()).toEqual({ objects: [x], connections: [conn] }), { timeout: 10_000 })
    }, 60_000)

    it('A3 deleted, written, undone with Ctrl+Z, killed: the reload does not delete again', async () => {
      const { w, kv, tab, x } = await classic()
      w.server.durable = () => false
      promote(tab)
      tab.store.getState().deleteObject(x)
      await vi.waitFor(() => expect(tab.lists().objects).toEqual([x]), { timeout: 5_000 })
      tab.undoHistory.undo()
      expect(tab.has(x), 'void-run guard: the real undo').toBe(true)
      await wait(400); expect(tab.lists().objects).toEqual([])
      tab.save(); const disk = kv.snapshot(); tab.close()
      const next = await reload(w, disk)
      await wait(3_000)
      expect(next.lists()).toEqual({ objects: [], connections: [] })
      expect(next.intent(x)?.op).not.toBe('delete')
    }, 60_000)

    it('A4 the delete was made BEFORE the promotion, the tab reloads before the server answered', async () => {
      const { w, kv, tab, x, conn } = await classic()
      w.server.durable = () => false; w.server.answers = false
      tab.store.getState().deleteObject(x)
      await wait(500)
      promote(tab); await wait(300)
      expect(tab.lists().objects).toEqual([])
      tab.save(); const disk = kv.snapshot(); tab.close(); w.server.answers = true; w.server.leftAside = () => [x, conn]
      const next = await reload(w, disk)
      await wait(3_000)
      await vi.waitFor(() => expect(next.lists()).toEqual({ objects: [x], connections: [conn] }), { timeout: 15_000 })
    }, 60_000)

    it('A7 the server does not answer the reloaded page at once: the delete goes when it does, with no other reload', async () => {
      const { w, kv, tab, x, conn } = await classic()
      w.server.durable = () => false; w.server.answers = false
      tab.store.getState().deleteObject(x)
      await wait(500)
      promote(tab); await wait(300)
      tab.save(); const disk = kv.snapshot(); tab.close()
      const next = await reload(w, disk)
      const asked = w.server.asked
      await vi.waitFor(() => expect(w.server.asked).toBeGreaterThan(asked), { timeout: 15_000 })
      expect(next.lists().objects).toEqual([])
      w.server.answers = true
      await vi.waitFor(() => expect(next.lists()).toEqual({ objects: [x], connections: [conn] }), { timeout: 30_000 })
    }, 80_000)

    it('A6 deleted after the reload, not confirmed, then put back by Marie: the next page does not delete it again', async () => {
      const { w, kv, tab, x, conn } = await classic()
      promote(tab); await wait(300)
      tab.save(); let disk = kv.snapshot(); tab.close()
      const second = await reload(w, disk)
      w.server.durable = () => false
      const { store, h } = second
      if (!second.has(x)) store.setState((s) => ({ objects: [...s.objects, w.server.objects[x]], connections: [...s.connections, w.server.connections[conn]] }) as any)
      await wait(300)
      store.getState().deleteObject(x)
      await vi.waitFor(() => expect(second.lists().objects).toEqual([x]), { timeout: 8_000 })
      await wait(500)
      expect(second.intent(x)?.op, 'void-run guard: not confirmed').toBe('delete')
      arrives(h.meta, h.meta.doc(), (d: any) => { d.deletedObjectIds.splice(0); d.deletedConnectionIds.splice(0) })
      second.save(); disk = disk.snapshot(); second.close()
      const third = await reload(w, disk)
      await wait(5_000)
      expect(third.lists().objects).toEqual([])
    }, 60_000)

    it('A5 an edit and a creation journaled by the stale tab reach the overlay after the reload', async () => {
      const { w, kv, tab, x, conn } = await classic()
      promote(tab)
      tab.store.getState().updateObject(x, { name: 'typed' })
      tab.store.getState().updateConnection(conn, { label: 'typed' } as any)
      const z = tab.add('Z')
      expect(tab.owed()).toBeGreaterThan(0)
      await wait(400); tab.save(); const disk = kv.snapshot(); tab.close()
      const next = await reload(w, disk)
      await vi.waitFor(() => {
        const objects = next.read('objectHead').objects
        expect(objects[x]?.name).toBe('typed'); expect(objects[z]?.name).toBe('Z')
        expect(next.read('connectionHead').connections[conn]?.label).toBe('typed')
      }, { timeout: 15_000 })
    }, 60_000)
  })

  describe('G. everyone received the delete before the promotion, then Marie put the object back', () => {
    /** Paul's page after his delete, and the server that holds it. */
    async function restored(edited: boolean, laterEdit = false) {
      const s = await classic()
      const { w, tab, x, y, conn } = s
      const [mx, mc] = [{ ...w.server.objects[x], ...(edited ? { name: 'Marie' } : {}) }, w.server.connections[conn]]
      w.server.durable = () => false
      tab.store.getState().deleteObject(x)
      await vi.waitFor(() => { expect(tab.read('objects').objects[x]).toBeUndefined(); expect(tab.read('connections').connections[conn]).toBeUndefined() }, { timeout: 5_000 })
      await wait(600)
      const received = new Map((['objects', 'connections'] as const).map((role) => [idOf(w.urls[role]), A.load(A.save(tab.h[role].doc()))]))
      if (laterEdit) {
        tab.store.getState().updateObject(y, { name: 'not received' })
        await vi.waitFor(() => expect(tab.read('objects').objects[y].name).toBe('not received'), { timeout: 5_000 })
        await wait(600)
      }
      expect(tab.intent(x)?.op, 'void-run guard: not confirmed').toBe('delete')
      w.server.objects = { ...w.server.objects, [x]: mx }; w.server.connections = { ...w.server.connections, [conn]: mc }
      /** `ms` after its first question the server answers, change by change. */
      const answerAfter = (ms: number) => {
        let from = 0
        w.server.leftAside = () => undefined
        w.server.durable = (id, heads) => {
          from ||= Date.now()
          const doc = received.get(id)
          return Date.now() - from >= ms && (!doc || A.hasHeads(doc, [...heads]))
        }
      }
      return { ...s, answerAfter }
    }
    const nothingDeleted = { objects: [], connections: [] }

    it.each([0, 300, 1_500, 5_000, Infinity].flatMap((ms) => [[ms, false], [ms, true]] as const))('G1 reload, the server answers after %s ms, Marie edited it: %s: everything of hers stays', async (ms, edited) => {
      const { w, kv, tab, x, answerAfter } = await restored(edited)
      promote(tab); tab.save(); const disk = kv.snapshot(); tab.close()
      answerAfter(ms)
      const next = await reload(w, disk)
      await wait(Math.min(ms, 5_000) + 3_000)
      expect(next.lists()).toEqual(nothingDeleted)
      expect(await next.rows()).toEqual([])
      if (ms === Infinity) { expect(next.intent(x)?.op).toBe('delete'); expect(next.owed(), 'Saving').toBeGreaterThan(0) } else {
        await vi.waitFor(() => { expect(next.intent(x)).toBeUndefined(); expect(next.owed()).toBe(0) }, { timeout: 20_000 })
        expect(next.lists()).toEqual(nothingDeleted)
      }
    }, 60_000)

    it.each([0, 300, 1_500, 5_000, Infinity].flatMap((ms) => [[ms, false], [ms, true]] as const))('G2 the tab stays open, the server answers after %s ms, Marie edited it: %s: everything of hers stays', async (ms, edited) => {
      const { tab, x, answerAfter } = await restored(edited)
      answerAfter(ms)
      promote(tab)
      await wait(Math.min(ms, 5_000) + 3_000)
      expect(tab.lists()).toEqual(nothingDeleted)
      expect(await tab.rows()).toEqual([])
      if (ms === Infinity) { expect(tab.intent(x)?.op).toBe('delete'); expect(tab.owed(), 'Saving').toBeGreaterThan(0) } else {
        await vi.waitFor(() => { expect(tab.intent(x)).toBeUndefined(); expect(tab.owed()).toBe(0) }, { timeout: 20_000 })
        expect(tab.lists()).toEqual(nothingDeleted)
      }
    }, 60_000)

    it.each(['reloaded', 'open'])('G3 (%s) the server holds the delete but not a later edit of the same document: the delete is not made again', async (how) => {
      const { w, kv, tab, answerAfter } = await restored(false, true)
      answerAfter(300)
      promote(tab)
      let page = tab
      if (how === 'reloaded') { tab.save(); const disk = kv.snapshot(); tab.close(); page = await reload(w, disk) }
      await wait(6_000)
      expect(page.lists()).toEqual(nothingDeleted)
    }, 60_000)
  })

  describe('G. a second delete is not taken for the first, which everyone received', () => {
    /** X deleted and received by all, but not confirmed to Paul. */
    async function deletedOnce() {
      const s = await classic()
      const { w, tab, x } = s
      w.server.durable = () => false
      tab.store.getState().deleteObject(x)
      await vi.waitFor(() => expect(tab.read('objects').objects[x]).toBeUndefined(), { timeout: 5_000 })
      await wait(1_200)
      /** From here on the server holds what the documents hold, and nothing later. */
      const received = () => {
        const docs = new Map((['objects', 'connections'] as const).map((role) => [idOf(w.urls[role]), A.load(A.save(tab.h[role].doc()))]))
        w.server.durable = (id, heads) => !docs.has(id) || A.hasHeads(docs.get(id)!, [...heads])
      }
      return { ...s, received }
    }
    it.each(['reloaded', 'open'])('G4 (%s) Paul undid it, then deleted again after the promotion', async (how) => {
      const { w, kv, tab, x, received } = await deletedOnce()
      tab.undoHistory.undo()
      await vi.waitFor(() => expect(tab.read('objects').objects[x]).toBeTruthy(), { timeout: 5_000 })
      await wait(1_200)
      promote(tab)
      tab.store.getState().deleteObject(x)
      if (how === 'reloaded') { await wait(200); tab.save(); const disk = kv.snapshot(); tab.close(); received(); const next = await reload(w, disk); await vi.waitFor(() => expect(next.lists().objects).toEqual([x]), { timeout: 15_000 }) } else {
        received()
        await vi.waitFor(() => expect(tab.lists().objects).toEqual([x]), { timeout: 15_000 })
      }
    }, 60_000)

    it('G6 the answer about the first delete comes after Marie put it back and he deleted it again', async () => {
      const { w, tab, x, received } = await deletedOnce()
      const hers = w.server.objects[x]
      let release = () => {}
      const gate = new Promise<void>((resolve) => { release = resolve })
      let asked = 0
      received()
      w.server.slow = () => { asked += 1; return gate }
      promote(tab)
      await wait(400)
      expect(asked, 'void-run guard').toBeGreaterThan(0)
      arrives(tab.h.objects, tab.h.objects.doc(), (doc: any) => { doc.objects[x] = hers })
      if (!tab.has(x)) tab.store.setState((s: any) => ({ objects: [...s.objects, hers] }) as any)
      await wait(50)
      tab.store.getState().deleteObject(x)
      release()
      await vi.waitFor(() => expect(tab.lists().objects).toEqual([x]), { timeout: 20_000 })
    }, 60_000)

    it.each(['reloaded', 'open'])('G5 (%s) Marie put it back, he saw it and deleted it again after the promotion', async (how) => {
      const { w, kv, tab, x, received } = await deletedOnce()
      const hers = w.server.objects[x]
      arrives(tab.h.objects, tab.h.objects.doc(), (doc: any) => { doc.objects[x] = hers })
      await vi.waitFor(() => expect(tab.has(x)).toBe(true), { timeout: 5_000 })
      promote(tab)
      tab.store.getState().deleteObject(x)
      if (how === 'reloaded') { await wait(200); tab.save(); const disk = kv.snapshot(); tab.close(); received(); const next = await reload(w, disk); await vi.waitFor(() => expect(next.lists().objects).toEqual([x]), { timeout: 15_000 }) } else {
        received()
        await vi.waitFor(() => expect(tab.lists().objects).toEqual([x]), { timeout: 15_000 })
      }
    }, 60_000)
  })

  it('I1 the promotion is announced while the tab boots: the tab knows, and its delete reaches everyone', async () => {
    const { w, kv, tab, x, conn } = await classic()
    const disk = kv.snapshot(); tab.close()
    const page = await openTab(w, disk, (h) => setTimeout(() => h.root.change((d: any) => { d.registrySummaryOnly = true }), 0))
    expect(page.bridge.isBootFromServerActive(), 'void-run guard: it booted as a classic tab').toBe(false)
    expect(page.status.getState().workspaceContractStale).toBe(true)
    w.server.durable = (id) => ![w.urls.objects, w.urls.connections].some((url) => idOf(url) === id)
    page.store.getState().deleteObject(x)
    await vi.waitFor(() => expect(page.lists()).toEqual({ objects: [x], connections: [conn] }), { timeout: 8_000 })
    await vi.waitFor(() => expect(page.owed()).toBe(0), { timeout: 10_000 })
  }, 60_000)

  it.each(['before the server answered', 'after it'])('H5 everyone received the delete, Paul undoes it %s: X is back for everyone after the reload, never « Synced » before', async (when) => {
    const { w, kv, tab, x, y, conn } = await classic()
    w.server.durable = () => false
    tab.store.getState().deleteObject(x)
    await vi.waitFor(() => { expect(tab.read('objects').objects[x]).toBeUndefined(); expect(tab.read('connections').connections[conn]).toBeUndefined() }, { timeout: 5_000 })
    await wait(600)
    const received = new Map((['objects', 'connections'] as const).map((role) => [idOf(w.urls[role]), A.load(A.save(tab.h[role].doc()))]))
    const held = (id: string, heads: readonly string[]) => !received.has(id) || A.hasHeads(received.get(id)!, [...heads])
    delete w.server.objects[x]; delete w.server.connections[conn]
    // Another edit of the same document, which the server never settles.
    if (when === 'after it') { tab.store.getState().updateObject(y, { name: 'in conflict' }); await vi.waitFor(() => expect(tab.read('objects').objects[y].name).toBe('in conflict'), { timeout: 5_000 }); await wait(600); w.server.durable = held }
    promote(tab)
    if (when === 'after it') await vi.waitFor(() => expect(tab.intent(conn)).toBeUndefined(), { timeout: 10_000 }); else await wait(400)
    tab.undoHistory.undo()
    if (!tab.has(x)) tab.undoHistory.undo()
    expect(tab.has(x), 'void-run guard').toBe(true)
    w.server.durable = held
    await wait(3_000)
    expect(tab.owed(), 'X is nowhere but here').toBeGreaterThan(0)
    expect(tab.intent(x)?.op).toBe('upsert')
    tab.save(); const disk = kv.snapshot(); tab.close()
    const next = await reload(w, disk)
    await vi.waitFor(() => { expect(next.read('objectHead').objects[x]).toBeTruthy(); expect(next.read('connectionHead').connections[conn]).toBeTruthy() }, { timeout: 15_000 })
    expect(next.lists()).toEqual({ objects: [], connections: [] })
  }, 60_000)

  it('H1 the object waits for an answer to a question: its connection waits with it', async () => {
    const { w, kv, tab, x, conn } = await classic()
    w.server.durable = () => false
    w.server.objects = { ...w.server.objects, [x]: { ...w.server.objects[x], name: 'Marie' } }
    promote(tab)
    tab.store.getState().deleteObject(x)
    await vi.waitFor(async () => expect((await tab.rows()).map((row) => row.entityId)).toEqual([x]), { timeout: 8_000 })
    await wait(1_500)
    expect(tab.lists()).toEqual({ objects: [], connections: [] })
    tab.save(); const disk = kv.snapshot(); tab.close()
    const next = await reload(w, disk)
    await wait(4_000)
    expect(next.lists()).toEqual({ objects: [], connections: [] })
    expect(next.intent(conn)?.op).not.toBe('delete')
  }, 60_000)

  it.each(['one gesture', 'two gestures'])('H3 X waits for an answer, Y is deleted (%s): their connection does not stay hanging', async (how) => {
    const { w, tab, x, y, conn } = await classic()
    w.server.durable = () => false
    w.server.objects = { ...w.server.objects, [x]: { ...w.server.objects[x], name: 'Marie' } }
    promote(tab)
    if (how === 'one gesture') {
      tab.store.setState((s: any) => ({
        objects: [], connections: [], pendingDeletedObjectIds: [x, y], pendingDeletedConnectionIds: [conn],
        diagrams: s.diagrams,
      }) as any)
    } else { tab.store.getState().deleteObject(x); tab.store.getState().deleteObject(y) }
    await vi.waitFor(async () => expect((await tab.rows()).map((row) => row.entityId)).toEqual([x]), { timeout: 8_000 })
    await vi.waitFor(() => expect(tab.lists()).toEqual({ objects: [y], connections: [conn] }), { timeout: 8_000 })
  }, 60_000)

  it('H4 X put back by Marie, then Paul deletes only its connection: that delete is his, it goes', async () => {
    const { w, kv, tab, x, conn } = await classic()
    w.server.durable = () => false
    tab.store.getState().deleteObject(x)
    await vi.waitFor(() => { expect(tab.read('objects').objects[x]).toBeUndefined(); expect(tab.read('connections').connections[conn]).toBeUndefined() }, { timeout: 5_000 })
    await wait(1_200)
    arrives(tab.h.connections, tab.h.connections.doc(), (doc: any) => { doc.connections[conn] = w.server.connections[conn] })
    arrives(tab.h.objects, tab.h.objects.doc(), (doc: any) => { doc.objects[x] = w.server.objects[x] })
    await vi.waitFor(() => expect(tab.store.getState().connections.some(({ id }) => id === conn) && tab.has(x)).toBe(true), { timeout: 5_000 })
    const received = new Map((['objects', 'connections'] as const).map((role) => [idOf(w.urls[role]), A.load(A.save(tab.h[role].doc()))]))
    promote(tab)
    tab.store.getState().deleteConnection(conn)
    await wait(200); tab.save(); const disk = kv.snapshot(); tab.close()
    w.server.durable = (id, heads) => !received.has(id) || A.hasHeads(received.get(id)!, [...heads])
    const next = await reload(w, disk)
    await vi.waitFor(() => expect(next.lists()).toEqual({ objects: [], connections: [conn] }), { timeout: 15_000 })
  }, 60_000)

  it.each(['reloaded', 'open'])('H6 (%s) X and Y went for everyone with one gesture, not their connection; Marie put only X back: the connection goes', async (how) => {
    const { w, kv, tab, x, y, conn } = await classic()
    w.server.durable = () => false
    const before = A.load(A.save(tab.h.connections.doc()))
    tab.store.setState((s: any) => ({ objects: [], connections: [], pendingDeletedObjectIds: [x, y], pendingDeletedConnectionIds: [conn], diagrams: s.diagrams }) as any)
    await vi.waitFor(() => { expect(tab.read('objects').objects).toEqual({}); expect(tab.read('connections').connections[conn]).toBeUndefined() }, { timeout: 5_000 })
    await wait(1_200)
    const received = new Map([[idOf(w.urls.objects), A.load(A.save(tab.h.objects.doc()))], [idOf(w.urls.connections), before]])
    w.server.durable = (id, heads) => !received.has(id) || A.hasHeads(received.get(id)!, [...heads])
    w.server.objects = { [x]: w.server.objects[x] }
    promote(tab)
    let page = tab
    if (how === 'reloaded') { await wait(200); tab.save(); const disk = kv.snapshot(); tab.close(); page = await reload(w, disk) }
    await vi.waitFor(() => expect(page.lists()).toEqual({ objects: [], connections: [conn] }), { timeout: 20_000 })
  }, 60_000)

  it.each(['reloaded', 'open'])('H7 (%s) X and the connection went for everyone, Marie put them back, Paul had deleted Y too: the connection goes with Y', async (how) => {
    const { w, kv, tab, x, y, conn } = await classic()
    w.server.durable = () => false
    tab.store.getState().deleteObject(x)
    await vi.waitFor(() => { expect(tab.read('objects').objects[x]).toBeUndefined(); expect(tab.read('connections').connections[conn]).toBeUndefined() }, { timeout: 5_000 })
    await wait(1_200)
    const received = new Map((['objects', 'connections'] as const).map((role) => [idOf(w.urls[role]), A.load(A.save(tab.h[role].doc()))]))
    tab.store.getState().deleteObject(y)
    await vi.waitFor(() => expect(tab.read('objects').objects[y]).toBeUndefined(), { timeout: 5_000 })
    await wait(1_200)
    w.server.durable = (id, heads) => !received.has(id) || A.hasHeads(received.get(id)!, [...heads])
    promote(tab)
    let page = tab
    if (how === 'reloaded') { await wait(200); tab.save(); const disk = kv.snapshot(); tab.close(); page = await reload(w, disk) }
    await vi.waitFor(() => expect(page.lists()).toEqual({ objects: [y], connections: [conn] }), { timeout: 20_000 })
  }, 60_000)

  it.each(['reloaded', 'open'].flatMap((how) => [[how, 'X alone'], [how, 'X and Y']] as const))('H8 (%s) %s went for everyone, the connection never left, and the server says so later; Marie put X back: the connection follows', async (how, gone) => {
    const { w, kv, tab, x, y, conn } = await classic()
    w.server.durable = () => false
    const hers = w.server.objects[x]
    if (gone === 'X alone') tab.store.getState().deleteObject(x)
    else tab.store.setState((s: any) => ({ objects: [], connections: [], pendingDeletedObjectIds: [x, y], pendingDeletedConnectionIds: [conn], diagrams: s.diagrams }) as any)
    await vi.waitFor(() => { expect(tab.read('objects').objects[x]).toBeUndefined(); expect(tab.read('connections').connections[conn]).toBeUndefined() }, { timeout: 5_000 })
    await wait(1_200)
    const objects = A.load(A.save(tab.h.objects.doc()))
    w.server.leftAside = () => undefined
    w.server.durable = (id, heads) => (id === idOf(w.urls.objects) ? A.hasHeads(objects, [...heads]) : id !== idOf(w.urls.connections))
    if (gone === 'X and Y') w.server.objects = { [x]: w.server.objects[x] }
    promote(tab)
    let page = tab
    if (how === 'reloaded') { await wait(200); tab.save(); const disk = kv.snapshot(); tab.close(); page = await reload(w, disk) }
    // On the screen of the open tab: its delete is not judged there any more.
    if (how === 'open') {
      arrives(tab.h.objects, tab.h.objects.doc(), (doc: any) => { doc.objects[x] = hers })
      await vi.waitFor(() => expect(tab.has(x), 'void-run guard').toBe(true), { timeout: 5_000 })
    }
    await wait(3_000)
    if (gone === 'X and Y') expect(page.intent(conn)?.op, 'void-run guard: the connection waits').toBe('delete')
    w.server.leftAside = (id) => (id === idOf(w.urls.connections) ? [conn] : undefined)
    await vi.waitFor(() => expect(page.intent(conn)?.op).not.toBe('delete'), { timeout: 30_000 })
    await wait(500)
    expect(page.lists()).toEqual({ objects: [], connections: gone === 'X alone' ? [] : [conn] })
  }, 90_000)

  it.each(['reloaded', 'open'])('H10 (%s) nobody got the delete of X, Marie renamed its connection: it goes with X, and Paul is told', async (how) => {
    const { w, kv, tab, x, conn } = await classic()
    w.server.durable = () => false
    tab.store.getState().deleteObject(x)
    await vi.waitFor(() => { expect(tab.read('objects').objects[x]).toBeUndefined(); expect(tab.read('connections').connections[conn]).toBeUndefined() }, { timeout: 5_000 })
    await wait(600)
    w.server.connections = { [conn]: { ...w.server.connections[conn], label: 'Marie' } }
    w.server.slow = how === 'open' ? undefined : () => new Promise(() => undefined)
    promote(tab)
    let page = tab
    if (how === 'reloaded') { await wait(200); tab.save(); const disk = kv.snapshot(); tab.close(); w.server.slow = undefined; page = await reload(w, disk) }
    await vi.waitFor(() => expect(page.lists()).toEqual({ objects: [x], connections: [conn] }), { timeout: 20_000 })
    const rows = await page.rows()
    expect(rows.map(({ entityId }) => entityId)).toEqual([conn])
    expect(JSON.stringify(rows)).toContain('Marie')
  }, 60_000)

  it.each(['reloaded', 'open'])('H9 (%s) two deletes in the same document, a first question never answered: both arrive', async (how) => {
    const { w, kv, tab, x, y, conn } = await classic()
    w.server.durable = () => false
    tab.store.getState().deleteObject(x)
    await vi.waitFor(() => expect(tab.read('objects').objects[x]).toBeUndefined(), { timeout: 5_000 })
    await wait(1_200)
    tab.store.getState().deleteObject(y)
    await vi.waitFor(() => expect(tab.read('objects').objects[y]).toBeUndefined(), { timeout: 5_000 })
    await wait(1_200)
    let hung = 0
    const never = (signal?: AbortSignal) => (signal && hung === 0
      ? (hung += 1, new Promise<void>((_, reject) => { signal.addEventListener('abort', () => reject(new Error('aborted'))) })) : Promise.resolve())
    w.server.slow = how === 'open' ? never : () => new Promise(() => undefined)
    promote(tab)
    let page = tab
    if (how === 'reloaded') { await wait(200); tab.save(); const disk = kv.snapshot(); tab.close(); w.server.slow = never; page = await reload(w, disk) }
    await vi.waitFor(() => {
      expect([...page.lists().objects].sort()).toEqual([x, y].sort()); expect(page.lists().connections).toEqual([conn])
    }, { timeout: 30_000 })
    expect(hung, 'void-run guard').toBe(1)
  }, 90_000)

  it.each(['reloaded', 'open'])('H11 (%s) forty deletes, one at a time, in one document, and one request in four never answered: every other one arrives in one pass', async (how) => {
    const { w, kv, tab } = await classic()
    const ids = Array.from({ length: 40 }, (_, n) => tab.add(`Many ${n}`))
    await vi.waitFor(() => expect(Object.keys(tab.read('objects').objects)).toHaveLength(42), { timeout: 5_000 })
    w.server.objects = tab.read('objects').objects
    await vi.waitFor(() => expect(tab.owed()).toBe(0), { timeout: 10_000 })
    w.server.durable = () => false
    for (const id of ids) { tab.store.getState().deleteObject(id); await vi.waitFor(() => expect(tab.read('objects').objects[id]).toBeUndefined(), { timeout: 5_000 }) }
    let [running, most, calls] = [0, 0, 0]
    let refusing = true
    w.server.slow = async () => {
      calls += 1; running += 1; most = Math.max(most, running)
      const refused = refusing && calls % 4 === 0
      await wait(100); running -= 1
      if (refused) throw new Error('no answer')
    }
    promote(tab)
    let page = tab
    if (how === 'reloaded') { tab.save(); const disk = kv.snapshot(); tab.close(); page = await reload(w, disk) }
    await vi.waitFor(() => expect(page.lists().objects.length).toBeGreaterThan(0), { timeout: 15_000, interval: 20 })
    expect(page.lists().objects.length, 'the first pass').toBeGreaterThanOrEqual(25)
    expect(most).toBeGreaterThan(1)
    expect(most, 'the server is spared: six, and the badge has questions of its own').toBeLessThanOrEqual(8)
    refusing = false
    await vi.waitFor(() => expect([...page.lists().objects].sort()).toEqual([...ids].sort()), { timeout: 20_000 })
  }, 90_000)

  it('H14 the question fails for a while and the badge does not: the delete leaves soon after, not at the retry', async () => {
    const { w, tab, x } = await classic()
    w.server.durable = () => false
    tab.store.getState().deleteObject(x)
    await vi.waitFor(() => expect(tab.read('objects').objects[x]).toBeUndefined(), { timeout: 5_000 })
    await wait(600)
    let refused = 0
    // Only the question about a delete has a deadline.
    w.server.slow = async (signal) => { if (signal) { refused += 1; throw new Error('no answer') } }
    promote(tab)
    // The retry waits 10 s, then 20 s: the next one is far.
    await wait(12_000)
    expect(refused, 'void-run guard').toBeGreaterThan(0)
    expect(tab.lists().objects).toEqual([])
    w.server.slow = undefined
    await vi.waitFor(() => expect(tab.lists().objects).toEqual([x]), { timeout: 5_000 })
  }, 60_000)

  it('H15 the badge says left aside, the question about the delete itself is not decided: asked again once, not at each answer', async () => {
    const { w, tab, x } = await classic()
    // Only the question about a delete has a deadline.
    let question = false; let asked = 0; let badge = 0
    w.server.durable = () => false; w.server.leftAside = () => (question ? undefined : [x])
    tab.store.getState().deleteObject(x)
    await vi.waitFor(() => expect(tab.read('objects').objects[x]).toBeUndefined(), { timeout: 5_000 })
    await wait(600)
    w.server.slow = async (signal) => { question = signal !== undefined; if (question) asked += 1; else badge += 1 }
    promote(tab)
    await wait(9_000)
    expect(asked, 'void-run guard').toBeGreaterThan(0)
    expect(badge, 'void-run guard').toBeGreaterThan(4)
    expect(asked, 'the first question, then the one the badge brings').toBeLessThanOrEqual(3)
  }, 60_000)

  it('H16 the server does not know for a while, then says left aside: the delete leaves soon after, not at the retry', async () => {
    const { w, tab, x } = await classic()
    let known = false; let asked = 0
    w.server.durable = () => false; w.server.leftAside = () => (known ? [x] : undefined)
    w.server.slow = async () => { asked += 1 }
    tab.store.getState().deleteObject(x)
    await vi.waitFor(() => expect(tab.read('objects').objects[x]).toBeUndefined(), { timeout: 5_000 })
    await wait(600)
    promote(tab)
    // As in H14: the next retry is far.
    asked = 0
    await wait(12_000)
    expect(asked, 'void-run guard').toBeGreaterThan(1)
    expect(tab.lists().objects).toEqual([])
    known = true
    await vi.waitFor(() => expect(tab.lists().objects).toEqual([x]), { timeout: 5_000 })
  }, 60_000)

  it('H13 an undo whose fate the server cannot tell: what is typed next does not ask again each time', async () => {
    const { w, tab, x, y } = await classic()
    // Not here, and not there either: unknown.
    w.server.durable = () => false; w.server.leftAside = () => undefined
    tab.store.getState().deleteObject(x)
    await vi.waitFor(() => expect(tab.read('objects').objects[x]).toBeUndefined(), { timeout: 5_000 })
    await wait(600)
    promote(tab)
    tab.undoHistory.undo()
    await vi.waitFor(() => expect(tab.has(x)).toBe(true))
    await wait(2_000)
    let asked = 0
    w.server.slow = async () => { asked += 1 }
    for (let n = 0; n < 30; n += 1) { tab.store.getState().updateObject(y, { name: `typed ${n}` }); await wait(100) }
    expect(asked).toBeLessThanOrEqual(12)
  }, 60_000)

  it('H2 a connection deleted first, by itself, still goes when its object waits', async () => {
    const { w, tab, x, conn } = await classic()
    w.server.durable = () => false
    w.server.objects = { ...w.server.objects, [x]: { ...w.server.objects[x], name: 'Marie' } }
    w.server.answers = false
    promote(tab)
    tab.store.getState().deleteConnection(conn)
    await wait(300)
    tab.store.getState().deleteObject(x)
    await wait(300)
    w.server.answers = true
    await vi.waitFor(() => expect(tab.lists()).toEqual({ objects: [], connections: [conn] }), { timeout: 20_000 })
  }, 60_000)

  describe('B. two tabs of one browser', () => {
    async function two() {
      const s = await classic()
      const b = await openTab(s.w, s.kv)
      b.canvas()
      expect(b.has(s.x), 'void-run guard').toBe(true)
      link(s.tab, b)
      s.w.server.durable = () => false
      promote(s.tab)
      await vi.waitFor(() => expect(b.status.getState().workspaceContractStale).toBe(true))
      return { ...s, a: s.tab, b }
    }
    const state = async (t: Tab, x: string) => ({
      lists: t.lists().objects, overlay: t.read('objectHead').objects[x]?.name, intent: t.intent(x)?.op,
      rows: (await t.rows()).map((r) => r.entityId), owed: t.owed(),
    })

    it('B1 A deletes X; B, which still shows it, edits it; B reloads: not silently lost', async () => {
      const { w, kv, a, b, x } = await two()
      a.store.getState().deleteObject(x)
      await vi.waitFor(() => expect(b.lists().objects).toEqual([x]), { timeout: 5_000 })
      expect(b.has(x), 'void-run guard: B still shows it').toBe(true)
      b.store.getState().updateObject(x, { name: 'typed in B' })
      await wait(500)
      const inB = await state(b, x)
      b.save(); b.close()
      const next = await reload(w, kv)
      await wait(3_000)
      const out = await state(next, x)
      expect(inB.owed).toBeGreaterThan(0)
      expect(out.overlay === 'typed in B' || out.rows.includes(x) || out.intent === 'upsert', JSON.stringify(out)).toBe(true)
    }, 60_000)

    it('B2 B edits X first (journaled only), then A, which does not see it, deletes X', async () => {
      const { w, kv, a, b, x } = await two()
      b.store.getState().updateObject(x, { name: 'typed in B' })
      await wait(500)
      a.store.getState().deleteObject(x)
      await wait(1_500)
      b.save(); b.close()
      const next = await reload(w, kv)
      await wait(3_000)
      const out = await state(next, x)
      expect(out.overlay === 'typed in B' || out.rows.includes(x) || out.intent === 'upsert', JSON.stringify(out)).toBe(true)
    }, 60_000)

    it('B3 both tabs delete X, A undoes: B must not delete it again', async () => {
      const { a, b, x, y } = await two()
      a.store.getState().deleteObject(x)
      await vi.waitFor(() => expect(b.lists().objects).toEqual([x]), { timeout: 5_000 })
      b.store.getState().deleteObject(x)
      await wait(1_000)
      a.undoHistory.undo()
      await vi.waitFor(() => expect(a.lists().objects).toEqual([]), { timeout: 5_000 })
      // Ordinary work in B: a new pass.
      b.store.getState().deleteObject(y)
      await vi.waitFor(() => expect(b.lists().objects).toContain(y), { timeout: 5_000 })
      await wait(500)
      expect(a.lists().objects).toEqual([y])
    }, 60_000)

    it('B4 A deletes X, B edits X, A undoes: the edit survives', async () => {
      const { w, kv, a, b, x } = await two()
      a.store.getState().deleteObject(x)
      await vi.waitFor(() => expect(b.lists().objects).toEqual([x]), { timeout: 5_000 })
      b.store.getState().updateObject(x, { name: 'typed in B' })
      a.undoHistory.undo()
      await wait(800)
      expect(a.lists().objects).toEqual([])
      a.save(); a.close(); b.close()
      const next = await reload(w, kv)
      await vi.waitFor(() => expect(next.read('objectHead').objects[x]?.name).toBe('typed in B'), { timeout: 15_000 })
      expect(next.lists().objects).toEqual([])
    }, 60_000)

    it('B5 A holds an unanswered delete; B reloads into summary: written once', async () => {
      const { w, kv, a, b, x, conn } = await two()
      w.server.answers = false
      a.store.getState().deleteObject(x)
      await wait(600)
      b.save(); b.close()
      const next = await reload(w, kv)
      link(a, next)
      w.server.answers = true
      await vi.waitFor(() => expect(a.lists().objects).toContain(x), { timeout: 25_000 })
      await wait(3_000)
      expect(a.lists()).toEqual({ objects: [x], connections: [conn] })
    }, 60_000)
  })

  describe('C. ModelMeta not there when the delete must be written', () => {
    it('C1 its content is not loaded at the delete, then is: written without another gesture', async () => {
      const { tab, x, w } = await classic()
      w.server.durable = () => false
      promote(tab)
      await wait(300)
      const doc = tab.h.meta.doc.bind(tab.h.meta)
      let there = false
      tab.h.meta.doc = () => (there ? doc() : undefined)
      tab.store.getState().deleteObject(x)
      await wait(1_500)
      const during = tab.owed()
      there = true
      expect(copy(doc()).deletedObjectIds).toEqual([])
      expect(during, 'never Synced').toBeGreaterThan(0)
      await vi.waitFor(() => expect(copy(doc()).deletedObjectIds).toEqual([x]), { timeout: 20_000 })
    }, 60_000)

    it('C2 the write in ModelMeta throws once: still owed, then written', async () => {
      const { tab, x, w } = await classic()
      w.server.durable = () => false
      promote(tab)
      await wait(300)
      const real = tab.h.meta.change.bind(tab.h.meta)
      let failed = 0
      tab.h.meta.change = (...args: any[]) => { if (failed < 1) { failed += 1; throw new Error('injected') } return real(...args) }
      tab.store.getState().deleteObject(x)
      await wait(1_500)
      expect(failed, 'void-run guard').toBe(1)
      if (!tab.lists().objects.length) expect(tab.owed()).toBeGreaterThan(0)
      await vi.waitFor(() => expect(tab.lists().objects).toEqual([x]), { timeout: 25_000 })
    }, 60_000)

    it('C3 a tag changed while ModelMeta is not loaded: never Synced', async () => {
      const { tab } = await classic()
      promote(tab); await wait(300)
      const doc = tab.h.meta.doc.bind(tab.h.meta)
      let there = false
      tab.h.meta.doc = () => (there ? doc() : undefined)
      tab.store.setState({ tags: [{ tagId: 't1', name: 'T1' }] } as any)
      await wait(2_000)
      const during = tab.owed(); const written = copy(doc()).tagSnapshots.t1
      there = true
      expect(written !== undefined || during > 0).toBe(true)
    }, 60_000)
  })

  describe('D. delete, undo, edit, delete', () => {
    it('D1 all after the promotion, every step written, then the reload', async () => {
      const { tab, x, w, kv } = await classic()
      w.server.durable = () => false
      promote(tab)
      tab.store.getState().deleteObject(x)
      await vi.waitFor(() => expect(tab.lists().objects).toEqual([x]), { timeout: 5_000 })
      tab.undoHistory.undo()
      await vi.waitFor(() => expect(tab.lists().objects).toEqual([]), { timeout: 5_000 })
      tab.store.getState().updateObject(x, { name: 'edited after the undo' })
      await wait(500)
      expect(tab.intent(x)).toMatchObject({ op: 'upsert', snapshot: { name: 'edited after the undo' }, baseline: { name: 'X' } })
      tab.save(); const disk = kv.snapshot(); tab.close()
      const next = await reload(w, disk)
      await vi.waitFor(() => expect(next.read('objectHead').objects[x]?.name).toBe('edited after the undo'), { timeout: 15_000 })
      expect(next.lists()).toEqual({ objects: [], connections: [] })
    }, 60_000)

    it.each([false, true])('D2 deleted before the promotion (confirmed since: %s), undone, edited, deleted again: nobody else touched it, deleted', async (confirmed) => {
      const { tab, x, w } = await classic()
      w.server.durable = () => false
      tab.store.getState().deleteObject(x)
      await vi.waitFor(() => expect(tab.read('objects').objects[x]).toBeUndefined(), { timeout: 5_000 })
      promote(tab)
      await vi.waitFor(() => expect(tab.lists().objects).toEqual([x]), { timeout: 5_000 })
      if (confirmed) { w.server.durable = () => true; await vi.waitFor(() => expect(tab.owed()).toBe(0), { timeout: 10_000 }) }
      w.server.durable = () => false // nothing made from here on
      tab.undoHistory.undo()
      expect(tab.has(x)).toBe(true)
      await vi.waitFor(() => expect(tab.lists().objects).toEqual([]), { timeout: 5_000 })
      tab.store.getState().updateObject(x, { name: 'edited after the undo' })
      await wait(400)
      expect(tab.owed(), 'the edit is written nowhere yet').toBeGreaterThan(0)
      tab.store.getState().deleteObject(x)
      await wait(2_500)
      const out = { lists: tab.lists().objects, rows: (await tab.rows()).map((r) => r.entityId), intent: tab.intent(x)?.op, owed: tab.owed() }
      expect(out.lists, JSON.stringify(out)).toEqual([x])
    }, 60_000)
  })

  describe('E. a colleague, and the small collections', () => {
    const G = (id: string, name: string) => ({ id, name, objectIds: [] as string[], position: { x: 0, y: 0 }, size: { width: 10, height: 10 } })
    async function withGroups() {
      const s = await classic()
      s.tab.store.setState({ groups: [G('g1', 'G1'), G('g2', 'G2')], tags: [{ tagId: 't1', name: 'T1' }], domains: [{ id: 'd1', name: 'D1' }] } as any)
      await vi.waitFor(() => expect(s.tab.read('meta').groups.g2).toBeTruthy(), { timeout: 5_000 })
      await vi.waitFor(() => expect(s.tab.owed()).toBe(0), { timeout: 10_000 })
      return { ...s, before: A.clone(s.tab.h.meta.doc()) as A.Doc<any> }
    }
    const theirs = (d: any) => { d.groups.g1.name = 'Marie'; delete d.groups.g2; d.groups.g9 = G('g9', 'new, Marie'); d.domains.d1.name = 'Marie' }

    it.each(['before the tag edit', 'between the edit and its write', 'after the write'])('E1 groups changed by Marie, arriving %s: hers stay', async (when) => {
      const { tab, w, before } = await withGroups()
      w.server.durable = () => false
      promote(tab); await wait(300)
      const edit = () => tab.store.setState({ tags: [{ tagId: 't1', name: 'Paul' }] } as any)
      if (when.startsWith('before')) arrives(tab.h.meta, before, theirs)
      edit()
      if (when.startsWith('between')) arrives(tab.h.meta, before, theirs)
      await vi.waitFor(() => expect(tab.read('meta').tagSnapshots.t1.name).toBe('Paul'), { timeout: 5_000 })
      if (when.startsWith('after')) { arrives(tab.h.meta, before, theirs); await wait(200); tab.store.setState({ tags: [{ tagId: 't1', name: 'Paul 2' }] } as any); await wait(400) }
      const { groups, domains } = tab.read('meta')
      expect(Object.fromEntries(Object.entries(groups).map(([k, v]: any) => [k, v.name]))).toEqual({ g1: 'Marie', g9: 'new, Marie' })
      expect(domains.d1.name).toBe('Marie')
    }, 60_000)

    it.each([true, false])('E2 (promoted: %s) a tag edited here and one added by Marie before it is written: both stay', async (promoted) => {
      const { tab, before } = await withGroups()
      if (promoted) promote(tab)
      await wait(300)
      tab.store.setState({ tags: [{ tagId: 't1', name: 'Paul' }] } as any)
      arrives(tab.h.meta, before, (d: any) => { d.tagSnapshots.t2 = { tagId: 't2', name: 'Marie' } })
      await wait(1_500)
      const tags = tab.read('meta').tagSnapshots
      expect(tags.t2?.name).toBe('Marie')
      expect(tags.t1.name).toBe('Paul')
    }, 60_000)

    it('E3 an object deleted here leaves its group: written; the undo puts it back', async () => {
      const { tab, x } = await withGroups()
      promote(tab)
      tab.store.setState({ groups: [{ ...G('g1', 'G1'), objectIds: [x] }, G('g2', 'G2')] } as any)
      await vi.waitFor(() => expect(tab.read('meta').groups.g1.objectIds).toEqual([x]), { timeout: 5_000 })
      tab.store.getState().deleteObject(x)
      await vi.waitFor(() => { expect(tab.lists().objects).toEqual([x]); expect(tab.read('meta').groups.g1.objectIds).toEqual([]) }, { timeout: 5_000 })
      tab.undoHistory.undo()
      await vi.waitFor(() => { expect(tab.lists().objects).toEqual([]); expect(tab.read('meta').groups.g1.objectIds).toEqual([x]) }, { timeout: 5_000 })
    }, 60_000)
  })

  describe('F. diagrams', () => {
    async function withClosed() {
      const s = await classic()
      const make = (name: string) => s.tab.store.getState().addDiagram({ name, type: 'context', objectIds: [], connectionIds: [], groupIds: [], layouts: {} } as any)
      const id = make('Old'); const other = make('Other')
      await vi.waitFor(() => { const d = s.tab.read('shard').diagrams; expect(d[id]?.docUrl).toBeTruthy(); expect(d[other]?.docUrl).toBeTruthy() }, { timeout: 8_000 })
      s.tab.store.setState({ currentDiagramId: other })
      await wait(500)
      await vi.waitFor(() => expect(s.tab.owed()).toBe(0), { timeout: 10_000 })
      const handle: any = await s.tab.repo.find(s.tab.read('shard').diagrams[id].docUrl)
      const openHandle: any = await s.tab.repo.find(s.tab.read('shard').diagrams[other].docUrl)
      return { ...s, id, other, handle, openHandle }
    }
    it('F2 an object put on the OPEN diagram after the promotion reaches its document', async () => {
      const { tab, x, openHandle } = await withClosed()
      promote(tab); await wait(300)
      tab.store.getState().addObjectToDiagram(x)
      await vi.waitFor(() => expect(copy(openHandle.doc()).objectIds).toEqual([x]), { timeout: 5_000 })
    }, 60_000)
    it.each(['at once', 'later'])('F4 a name typed before the promotion, carried by the reload, then taken back: another reload %s does not bring it again', async (when) => {
      const { tab, id, w, kv } = await withClosed()
      const shard = idOf(w.urls.shard)
      w.server.durable = (documentId) => documentId !== shard
      tab.store.getState().updateDiagram(id, { name: 'Typed' } as any)
      await vi.waitFor(() => expect(tab.read('shard').diagrams[id].name).toBe('Typed'), { timeout: 5_000 })
      await wait(500)
      const { docUrl } = tab.read('shard').diagrams[id]
      const own = (page: Tab) => page.repo.find(docUrl) as Promise<any>
      const served = { ...tab.read('shard').diagrams[id], name: 'Old' }
      const keep = async (page: Tab) => { w.docs.set(docUrl, A.save((await own(page)).doc())); page.save() }
      await keep(tab)
      w.server.diagrams = { [id]: served }
      const promoted = new Repo({}).import<any>(w.docs.get(w.urls.root)!, { docId: idOf(w.urls.root) as any })
      promoted.change((d: any) => { d.registrySummaryOnly = true })
      w.docs.set(w.urls.root, A.save(promoted.doc()!))
      let disk = kv.snapshot(); tab.close()
      const second = await reload(w, disk)
      await vi.waitFor(async () => expect(copy((await own(second)).doc()).name).toBe('Typed'), { timeout: 15_000 })
      if (!second.store.getState().diagrams.some((d) => d.id === id)) second.store.setState((s) => ({ diagrams: [...s.diagrams, { ...served, name: 'Typed', layouts: {} }] }) as any)
      second.store.getState().updateDiagram(id, { name: 'Old' } as any)
      // At once: nothing debounced has run. Later: the document is confirmed.
      if (when === 'at once') window.dispatchEvent(new Event('pagehide'))
      await wait(when === 'at once' ? 50 : 1_500)
      expect(copy((await own(second)).doc()).name).toBe('Old')
      await keep(second)
      disk = disk.snapshot(); second.close()
      const third = await reload(w, disk)
      await wait(4_000)
      expect(copy((await own(third)).doc()).name).toBe('Old')
    }, 90_000)
    it('F5 a name typed before the promotion, taken back in the same tab: the reload does not bring it again', async () => {
      const { tab, id, w, kv } = await withClosed()
      const shard = idOf(w.urls.shard)
      w.server.durable = (documentId) => documentId !== shard
      tab.store.getState().updateDiagram(id, { name: 'Typed' } as any)
      await vi.waitFor(() => expect(tab.read('shard').diagrams[id].name).toBe('Typed'), { timeout: 5_000 })
      await wait(500)
      const { docUrl } = tab.read('shard').diagrams[id]
      const own = (page: Tab) => page.repo.find(docUrl) as Promise<any>
      promote(tab)
      await vi.waitFor(async () => expect(copy((await own(tab)).doc()).name).toBe('Typed'), { timeout: 10_000 })
      tab.store.getState().updateDiagram(id, { name: 'Old' } as any)
      await vi.waitFor(async () => expect(copy((await own(tab)).doc()).name).toBe('Old'), { timeout: 10_000 })
      await wait(1_500)
      w.docs.set(docUrl, A.save((await own(tab)).doc()))
      w.server.diagrams = { [id]: { ...tab.read('shard').diagrams[id], name: 'Old' } }
      tab.save(); const disk = kv.snapshot(); tab.close()
      const next = await reload(w, disk)
      await wait(4_000)
      expect(copy((await own(next)).doc()).name).toBe('Old')
    }, 60_000)
    it('F7 what a diagram Marie deleted still owed is let go after the promotion too; that of a new or a deleted diagram stays', async () => {
      const { tab, id } = await withClosed()
      const { pendingEntityIntents } = await import('./entityIntents')
      const owe = (diagramId: string) => pendingEntityIntents.recordUpsert(KEY, 'comment', `on ${diagramId}`, { id: `on ${diagramId}`, diagramId, text: 'hello' } as any)
      promote(tab); await wait(300)
      const { addDiagram, deleteDiagram } = tab.store.getState()
      const made = addDiagram({ name: 'Made', type: 'context', objectIds: [], connectionIds: [], groupIds: [], layouts: {} } as any)
      const mine = tab.store.getState().currentDiagramId!
      const gone = Object.keys(tab.read('shard').diagrams).find((one) => one !== id && one !== mine)!
      deleteDiagram(gone)
      await wait(300)
      expect(tab.intent(gone)?.op, 'void-run guard: his delete').toBe('delete')
      for (const one of [id, made]) owe(one)
      // Marie's deletes, in a tab the fence had not reached yet.
      arrives(tab.h.shard, tab.h.shard.doc(), (d: any) => { delete d.diagrams[id]; delete d.diagrams[gone] })
      await vi.waitFor(() => expect(tab.intent(`on ${id}`)).toBeUndefined(), { timeout: 5_000 })
      await wait(500)
      expect(tab.intent(`on ${made}`)?.op).toBe('upsert')
      expect(tab.intent(gone)?.op).toBe('delete')
    }, 60_000)
    it('F3 a diagram created after the promotion, then the reload: still there', async () => {
      const { tab, x, w, kv } = await withClosed()
      promote(tab); await wait(300)
      const made = tab.store.getState().addDiagram({ name: 'Made', type: 'context', objectIds: [x], connectionIds: [], groupIds: [], layouts: {} } as any)
      tab.store.setState({ currentDiagramId: made })
      await wait(800)
      const journal = tab.intents().map((i) => `${i.kind}:${i.op}`)
      tab.save(); const disk = kv.snapshot(); tab.close()
      const next = await reload(w, disk)
      await wait(3_000)
      const diagram = next.store.getState().diagrams.find((d) => d.id === made)
      expect(journal).toContain('diagram:upsert')
      expect(diagram?.name === 'Made' || next.intent(made)?.op === 'upsert').toBe(true)
    }, 60_000)
  })
})
