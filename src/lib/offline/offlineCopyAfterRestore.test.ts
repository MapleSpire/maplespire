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

// @vitest-environment jsdom

/**
 * A complete offline copy after the server was restored from a backup.
 *
 * Generations are counters kept in the database, so a restore moves them BACK.
 * Real here: the read-cache worker over an in-memory IndexedDB, its client, the
 * download, the change feed, and the server's own `roReadModelChanges`. Only
 * HTTP and the SQL rows under it are simulated (`FakeServer`).
 */

import 'fake-indexeddb/auto'
import { IDBFactory } from 'fake-indexeddb'
import * as A from '@automerge/automerge'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Not a static import: it would pull the server's sources into the browser's
// TypeScript program, whose stricter options they are not written for.
const CHANGE_FEED = '../../../server/src/readModel/changeFeed.js'
const { roReadModelChanges, readHistoryMark } = await import(/* @vite-ignore */ CHANGE_FEED) as {
  roReadModelChanges(db: unknown, key: unknown, options: unknown): Promise<Record<string, unknown>>
  readHistoryMark(db: unknown, key: unknown, generation: number): Promise<string | null>
}

const mocks = vi.hoisted(() => ({ apiFetch: vi.fn() }))
vi.mock('../api/http', () => ({ apiFetch: mocks.apiFetch, workspaceApiFetch: mocks.apiFetch }))

const WORKSPACE = { landscapeId: 'ls-restore', versionId: 'v1' }
const WORKSPACE_KEY = 'ls-restore/v1'

interface Row { name: string }
interface StoredEvent { generation: number; change_kind: string; payload: Record<string, unknown>; created_at: string }
interface State { generation: number; objects: Map<string, Row>; diagrams: Map<string, Row>; events: StoredEvent[] }
interface Edit { upsert?: Record<string, string>; remove?: string[]; diagrams?: Record<string, string>; removeDiagrams?: string[] }

/** The rows a restore moves back: projection state, change events, read model. */
class FakeServer {
  state: State = { generation: 0, objects: new Map(), diagrams: new Map(), events: [] }
  requests: string[] = []
  /** false: an older server, which knows no history mark. */
  marks = true
  /** The DiagramDoc sent with a diagram, for the tests that look at one. */
  readonly docs = new Map<string, { docUrl: string; doc: string }>()
  /** Runs before a request is answered: a pause, a failure, another tab. */
  before: ((pathname: string) => Promise<void> | void) | null = null
  private clock = Date.parse('2026-12-01T00:00:00Z')
  readonly plane: 'ordinary' | 'summary'

  constructor(plane: 'ordinary' | 'summary') { this.plane = plane }

  /** One projection: its rows, its event and its generation, together. */
  edit(edit: Edit): void {
    const upsertIds = Object.keys(edit.upsert ?? {})
    const deleteIds = edit.remove ?? []
    for (const id of upsertIds) this.state.objects.set(id, { name: edit.upsert![id] })
    for (const id of deleteIds) this.state.objects.delete(id)
    for (const [id, name] of Object.entries(edit.diagrams ?? {})) this.state.diagrams.set(id, { name })
    for (const id of edit.removeDiagrams ?? []) this.state.diagrams.delete(id)
    this.state.generation += 1
    this.clock += 1_000
    const diagramsMoved = Boolean(edit.diagrams || edit.removeDiagrams)
    // The two planes announce a diagram change differently: the summary one
    // with a scoped reset and no ids, the ordinary one with the exact lists.
    const event = !diagramsMoved
      ? { change_kind: 'objects', payload: { upsertIds, deleteIds } }
      : this.plane === 'summary'
        ? { change_kind: 'reset', payload: { scope: 'diagrams' } }
        : {
          change_kind: 'reset',
          payload: {
            scope: 'all',
            exact: { diagrams: { upsertIds: Object.keys(edit.diagrams ?? {}), deleteIds: edit.removeDiagrams ?? [] } },
          },
        }
    this.state.events.push({ generation: this.state.generation, created_at: new Date(this.clock).toISOString(), ...event })
  }

  /** Quiet edits on one object, up to `generation`. */
  advanceTo(generation: number, id = 'filler'): void {
    while (this.state.generation < generation) this.edit({ upsert: { [id]: `${id} ${this.state.generation + 1}` } })
  }

  backup(): State { return structuredClone(this.state) }
  restore(backup: State): void { this.state = structuredClone(backup) }

  private readonly db = {
    query: async (text: string, params: unknown[] = []) => {
      if (text.includes('FROM read_model_projection_state')) {
        return { rows: [{ projected_generation: String(this.state.generation) }], rowCount: 1 }
      }
      if (text.includes('FROM read_model_change_events')) {
        const asked = Number(params[2])
        const rows = (text.includes('generation = $3')
          ? this.state.events.filter((event) => event.generation === asked)
          : this.state.events.filter((event) => event.generation > asked).slice(0, Number(params[3])))
          .map((event) => ({ ...event, event_at: String(Date.parse(event.created_at) * 1_000) }))
        return { rows, rowCount: rows.length }
      }
      throw new Error(`unexpected SQL: ${text}`)
    },
  }

  private objectItem(id: string) {
    const { name } = this.state.objects.get(id)!
    return { id, kind: 'object', name, type: 'app', parentId: null, childCount: 0, searchText: name, payload: { id, name, type: 'app' } }
  }

  private diagramItem(id: string) {
    return { diagramId: id, objectIds: [], connectionIds: [], groupIds: [], name: this.state.diagrams.get(id)!.name, type: 'container', ...this.docs.get(id) }
  }

  readonly fetch = async (url: string): Promise<Response> => {
    const { pathname, searchParams } = new URL(url, 'http://localhost')
    this.requests.push(pathname)
    await this.before?.(pathname)
    const ids = (searchParams.get('ids') ?? '').split(',').filter(Boolean)
    const page = (items: unknown[]) => ({ projectionGeneration: this.state.generation, items, nextCursor: null, total: items.length })
    const body = await (async () => {
      switch (pathname) {
        case '/api/model/cache/changes':
          return roReadModelChanges(this.db as never, WORKSPACE, {
            afterGeneration: Number(searchParams.get('afterGeneration') ?? 0),
            limit: Number(searchParams.get('limit') ?? 100),
            mark: this.marks ? searchParams.get('mark') : null,
          }).then((answer) => (this.marks ? answer : { ...answer, mark: undefined, sameHistory: undefined }))
        case '/api/model/cache/estimate':
          return { objectCount: 5, groupCount: 0, connectionCount: 0, rawPayloadBytes: 100, searchCharacters: 50, estimatedBytes: 1_000 }
        case '/api/model/cache/objects': return {
          ...page([...this.state.objects.keys()].map((id) => this.objectItem(id))),
          ...(this.marks ? { mark: await readHistoryMark(this.db, WORKSPACE, this.state.generation) } : {}),
        }
        case '/api/model/cache/objects/by-ids':
          return page(ids.filter((id) => this.state.objects.has(id)).map((id) => this.objectItem(id)))
        case '/api/model/cache/connections':
        case '/api/model/cache/connections/by-ids':
        case '/api/model/cache/connections/by-endpoints': return page([])
        case '/api/model/cache/diagrams': return page([...this.state.diagrams.keys()].map((id) => this.diagramItem(id)))
        case '/api/model/cache/diagrams/by-ids':
          return page(ids.filter((id) => this.state.diagrams.has(id)).map((id) => this.diagramItem(id)))
        default: return null
      }
    })()
    return new Response(JSON.stringify(body), { status: body ? 200 : 404, headers: { 'content-type': 'application/json' } })
  }

  /** What a correct offline copy holds. */
  truth(): Record<string, string> {
    return Object.fromEntries([
      ...[...this.state.objects].map(([id, row]) => [id, row.name]),
      ...[...this.state.diagrams].map(([id, row]) => [`diagram:${id}`, row.name]),
    ].sort())
  }
}

interface Tab {
  feed: typeof import('../modelQuery/modelReadCacheChangeFeed')
  availability: typeof import('./workspaceOfflineAvailability')
  worker: ReturnType<typeof import('../modelQuery/workerClient')['getModelReadCacheWorker']>
}

/** Worker replies come through one global `postMessage`: ids name their tab. */
let nextMessageId = 0
const replies = new Map<number, (data: unknown) => void>()

/** One browser tab: its own modules and its own real worker, on the browser's
 * one IndexedDB. */
async function openTab(plane: 'ordinary' | 'summary'): Promise<Tab> {
  vi.resetModules()
  const scope = globalThis as unknown as { onmessage: ((event: { data: unknown }) => void) | null; postMessage: unknown }
  scope.postMessage = (data: { id: number }) => {
    replies.get(data.id)?.(data)
    replies.delete(data.id)
  }
  await import('../../workers/modelReadCache.worker')
  const handle = scope.onmessage!
  vi.stubGlobal('Worker', class {
    onmessage: ((event: { data: unknown }) => void) | null = null
    onerror: unknown = null
    private readonly ids = new Map<number, number>()
    postMessage(data: { id: number; targetId?: number }): void {
      const id = ++nextMessageId
      this.ids.set(data.id, id)
      replies.set(id, (reply) => this.onmessage?.({ data: { ...(reply as object), id: data.id } }))
      handle.call(globalThis, {
        data: { ...data, id, ...(data.targetId !== undefined ? { targetId: this.ids.get(data.targetId) } : {}) },
      })
    }
    terminate(): void { /* in-process */ }
  })
  const { setActiveWorkspaceRef } = await import('../automerge/workspace')
  setActiveWorkspaceRef(WORKSPACE)
  if (plane === 'summary') {
    const { setWorkspaceSummaryActive } = await import('../modelQuery/summaryTier')
    setWorkspaceSummaryActive(true)
  } else {
    localStorage.setItem('maplespire:serverReadModel', 'true')
  }
  return {
    feed: await import('../modelQuery/modelReadCacheChangeFeed'),
    availability: await import('./workspaceOfflineAvailability'),
    worker: (await import('../modelQuery/workerClient')).getModelReadCacheWorker(),
  }
}

/** `navigator.locks` as far as the copy uses it: exclusive, ifAvailable or not. */
function fakeLocks() {
  const held = new Map<string, Promise<unknown>>()
  return {
    request: async (name: string, options: { ifAvailable?: boolean }, callback: (lock: unknown) => Promise<unknown>) => {
      if (options.ifAvailable && held.has(name)) return callback(null)
      while (held.has(name)) await held.get(name)
      let release = () => undefined as void
      held.set(name, new Promise<void>((resolve) => { release = resolve }))
      try { return await callback({ name }) } finally { held.delete(name); release() }
    },
  }
}

/** One store of the read cache, raw. */
async function rawStore(
  name: string, write?: (store: IDBObjectStore) => void, database = 'maplespire-model-read-cache',
): Promise<unknown[]> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(database)
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
  try {
    const tx = db.transaction(name, write ? 'readwrite' : 'readonly')
    write?.(tx.objectStore(name))
    return await new Promise((resolve, reject) => {
      const request = tx.objectStore(name).getAll()
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
  } finally {
    db.close()
  }
}

class FakeEventSource {
  static sources: FakeEventSource[] = []
  readonly listeners = new Map<string, Array<(event: Event) => void>>()
  readyState = 1
  readonly url: string
  constructor(url: string) { this.url = url; FakeEventSource.sources.push(this) }
  close(): void { this.readyState = 2 }
  addEventListener(type: string, listener: (event: Event) => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener])
  }
  emit(type: string, generation: number): void {
    for (const listener of this.listeners.get(type) ?? []) {
      listener(new MessageEvent(type, { data: JSON.stringify({ generation }) }))
    }
  }
}

describe.each(['ordinary', 'summary'] as const)('the offline copy after a restore (%s workspace)', (plane) => {
  let server: FakeServer
  let backup: State
  let feed: Tab['feed']
  let availability: Tab['availability']
  let worker: Tab['worker']

  /** What the copy answers offline, read through the real worker. */
  async function copy(): Promise<Record<string, string>> {
    const [objects, diagrams] = [
      await worker.searchObjects({ workspaceKey: WORKSPACE_KEY, query: '', limit: 100 }),
      await worker.queryDiagramList({ workspaceKey: WORKSPACE_KEY, limit: 60 }),
    ]
    return Object.fromEntries([
      ...objects.items.map((item) => [item.id, item.name]),
      ...diagrams.items.map((item) => [`diagram:${item.id}`, item.name]),
    ].sort())
  }

  const status = async () => (await worker.storageStatus({ workspaceKey: WORKSPACE_KEY }))[0]
  const outdated = async () => {
    const { copyLineage } = await import('../modelQuery/idbSchema')
    return copyLineage(await status())?.outdatedSince !== undefined
  }
  const downloads = () => server.requests.filter((pathname) => pathname === '/api/model/cache/diagrams').length

  beforeEach(async () => {
    vi.stubGlobal('indexedDB', new IDBFactory())
    FakeEventSource.sources = []
    localStorage.clear()
    ;({ feed, availability, worker } = await openTab(plane))

    server = new FakeServer(plane)
    mocks.apiFetch.mockReset()
    mocks.apiFetch.mockImplementation((url: string) => server.fetch(url))
    vi.spyOn(console, 'info').mockImplementation(() => undefined)

    server.edit({ upsert: { api: 'API at 500', db: 'Database' }, diagrams: { main: 'Main at 500' } })
    server.advanceTo(500)
    backup = server.backup()
    // Work the restore will undo: a rename, a creation, a deletion.
    server.edit({ upsert: { api: 'API at 900', ghost: 'Undone by the restore' }, remove: ['db'] })
    server.edit({ diagrams: { main: 'Main at 900', phantom: 'Undone too' } })
    server.advanceTo(900)
    await availability.makeWorkspaceAvailableOffline()
    // Control: the copy is complete, and the simulated server is readable.
    expect(await copy()).toEqual(server.truth())
    expect(await status()).toMatchObject({ coverage: 'full', pinned: true, serverGeneration: 900 })
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    Reflect.deleteProperty(navigator, 'locks')
    Reflect.deleteProperty(navigator, 'storage')
    vi.restoreAllMocks()
  })

  it('control: without a restore, the automatic update follows the server', async () => {
    server.edit({ upsert: { api: 'API at 901' }, remove: ['ghost'] })
    server.edit({ diagrams: { main: 'Main at 902' } })
    server.requests = []
    await feed.pollCurrentWorkspaceChangeFeed()
    expect(await copy()).toEqual(server.truth())
    // Followed by increments, and never called out of date.
    await feed.pollCurrentWorkspaceChangeFeed()
    expect(server.requests).not.toContain('/api/model/cache/objects')
    expect(await outdated()).toBe(false)
  })

  it('the automatic update replaces the copy', async () => {
    server.restore(backup)
    await feed.pollCurrentWorkspaceChangeFeed()
    expect(await copy()).toEqual(server.truth())
  })

  it('the automatic update replaces the copy after some new work, still below 900', async () => {
    server.restore(backup)
    server.edit({ upsert: { fresh: 'Created after the restore' } })
    await feed.pollCurrentWorkspaceChangeFeed()
    expect(await copy()).toEqual(server.truth())
  })

  it('a download the user asks for succeeds and replaces the copy', async () => {
    server.restore(backup)
    await availability.makeWorkspaceAvailableOffline()
    expect(await copy()).toEqual(server.truth())
  })

  it('a tab already open replaces the copy when its event stream reconnects', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
    vi.stubGlobal('EventSource', FakeEventSource)
    const stop = feed.installModelReadCacheChangeFeed()
    try {
      await vi.advanceTimersByTimeAsync(1_000)
      await vi.waitFor(() => expect(FakeEventSource.sources).toHaveLength(1))
      server.restore(backup)
      server.requests = []
      FakeEventSource.sources[0].emit('ready', server.state.generation)
      // The signal does arrive: what follows is not a missed wake-up.
      await vi.waitFor(() => expect(server.requests).toContain('/api/model/cache/changes'))
      await feed.pollCurrentWorkspaceChangeFeed()
      expect(await copy()).toEqual(server.truth())
    } finally {
      stop()
    }
  })

  it('replaces the copy when the server has already gone past 900 again', async () => {
    server.restore(backup)
    server.edit({ upsert: { fresh: 'Created after the restore' } })
    server.advanceTo(905, 'late')
    await feed.pollCurrentWorkspaceChangeFeed()
    expect(await copy()).toEqual(server.truth())
  })

  it('a requested download replaces the copy when the server is back at exactly 900', async () => {
    server.restore(backup)
    server.edit({ upsert: { fresh: 'Created after the restore' } })
    server.advanceTo(900, 'late')
    await availability.makeWorkspaceAvailableOffline()
    expect(await copy()).toEqual(server.truth())
  })

  it('workaround: removing the copy, then downloading it again', async () => {
    server.restore(backup)
    await availability.removeWorkspaceOfflineCopy()
    await availability.makeWorkspaceAvailableOffline()
    expect(await copy()).toEqual(server.truth())
    expect(await status()).toMatchObject({ coverage: 'full', pinned: true, serverGeneration: 500 })
  })

  it('the old copy answers, and says it is out of date, until the new one is complete', async () => {
    const old = server.truth()
    server.restore(backup)
    const seen: unknown[] = []
    server.before = async (pathname) => {
      if (pathname !== '/api/model/cache/diagrams') return
      const list = await worker.queryDiagramList({ workspaceKey: WORKSPACE_KEY, limit: 60 })
      seen.push([await copy(), list.outdated, list.generation, await outdated()])
    }
    await feed.pollCurrentWorkspaceChangeFeed()
    expect(seen).toEqual([[old, true, 900, true]])
    expect(await copy()).toEqual(server.truth())
    const list = await worker.queryDiagramList({ workspaceKey: WORKSPACE_KEY, limit: 60 })
    expect(list).toMatchObject({ generation: 500, coverage: 'full' })
    expect(list.outdated).toBeUndefined()
    expect(await outdated()).toBe(false)
  })

  it('no room for both copies: the old one stays, flagged, then the replacement resumes', async () => {
    const old = server.truth()
    server.restore(backup)
    const put = IDBObjectStore.prototype.put
    const full = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, value, key) {
      if (this.name === 'diagramMembership') throw new DOMException('full', 'QuotaExceededError')
      return put.call(this, value, key as IDBValidKey)
    })
    await expect(feed.pollCurrentWorkspaceChangeFeed()).rejects.toThrow()
    expect(await copy()).toEqual(old)
    expect(await outdated()).toBe(true)
    expect((await status()).offlineDownload).toMatchObject({ status: 'blocked-quota', errorCode: 'quota_exceeded' })
    full.mockRestore()
    // Not at each poll: every try may download the whole copy for nothing.
    const tried = downloads()
    await feed.pollCurrentWorkspaceChangeFeed()
    expect(downloads()).toBe(tried)
    expect(await copy()).toEqual(old)
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 6 * 60_000 })
    await feed.pollCurrentWorkspaceChangeFeed()
    expect(await copy()).toEqual(server.truth())
  })

  it('interrupted, then resumed by another tab: the old copy stays until the end', async () => {
    const old = server.truth()
    server.restore(backup)
    server.before = (pathname) => { if (pathname === '/api/model/cache/diagrams') throw new TypeError('network lost') }
    await expect(feed.pollCurrentWorkspaceChangeFeed()).rejects.toThrow('network lost')
    expect(await copy()).toEqual(old)
    expect((await status()).offlineDownload).toMatchObject({ status: 'interrupted', phase: 'diagrams' })
    server.before = null
    server.requests = []
    ;({ feed, worker } = await openTab(plane))
    expect(await outdated()).toBe(true)
    await feed.pollCurrentWorkspaceChangeFeed()
    expect(await copy()).toEqual(server.truth())
    // Resumed, not begun again: objects are read for the first page and the check only.
    expect(server.requests.filter((pathname) => pathname === '/api/model/cache/connections')).toHaveLength(0)
  })

  it('two tabs at once: one replacement, one result', async () => {
    Object.defineProperty(navigator, 'locks', { value: fakeLocks(), configurable: true })
    const second = await openTab(plane)
    server.restore(backup)
    server.requests = []
    const results = await Promise.allSettled([
      feed.pollCurrentWorkspaceChangeFeed(), second.feed.pollCurrentWorkspaceChangeFeed(),
    ])
    expect(results.filter((result) => result.status === 'fulfilled').length).toBeGreaterThanOrEqual(1)
    for (const result of results) {
      if (result.status === 'rejected') expect((result.reason as Error).name).toBe('OfflineCacheBusyError')
    }
    expect(downloads()).toBe(1)
    await Promise.all([feed.pollCurrentWorkspaceChangeFeed(), second.feed.pollCurrentWorkspaceChangeFeed()])
    expect(downloads()).toBe(1)
    expect(await copy()).toEqual(server.truth())
    expect(await outdated()).toBe(false)
  })

  it('a tab still applying an increment of the old copy cannot move the new one', async () => {
    Object.defineProperty(navigator, 'locks', { value: fakeLocks(), configurable: true })
    const second = await openTab(plane)
    server.edit({ upsert: { api: 'API at 901' } })
    let entered = false
    server.before = async (pathname) => {
      if (pathname !== '/api/model/cache/objects/by-ids' || entered) return
      entered = true
      // While this tab fetches 901, the server is restored, reaches 902 with
      // other work, and the other tab replaces the copy.
      server.restore(backup)
      server.advanceTo(902, 'late')
      await second.feed.pollCurrentWorkspaceChangeFeed()
      expect(await copy()).toEqual(server.truth())
      server.edit({ upsert: { late: 'late 903' } })
    }
    await feed.pollCurrentWorkspaceChangeFeed()
    expect(entered).toBe(true)
    expect((await status()).serverGeneration).toBe(902)
    server.before = null
    await feed.pollCurrentWorkspaceChangeFeed()
    expect(await copy()).toEqual(server.truth())
  })

  it('leaves unsent modifications untouched', async () => {
    const mutation = {
      workspaceKey: WORKSPACE_KEY, mutationId: 'unsent', entityKind: 'object', entityId: 'api', baseGeneration: 900,
      patch: { name: 'Renamed offline', bytes: new Uint8Array([0, 1, 255]) }, createdAt: 1, state: 'pending',
    }
    await rawStore('localMutations', (store) => { store.put(mutation) })
    server.restore(backup)
    await feed.pollCurrentWorkspaceChangeFeed()
    expect(await copy()).toEqual(server.truth())
    const [kept, ...others] = await rawStore('localMutations') as Array<typeof mutation>
    expect(others).toEqual([])
    // Another realm's Uint8Array: compared as numbers.
    expect({ ...kept, patch: { ...kept.patch, bytes: [...kept.patch.bytes] } })
      .toEqual({ ...mutation, patch: { ...mutation.patch, bytes: [0, 1, 255] } })
  })

  it('follows the server again after the replacement, by increments', async () => {
    server.restore(backup)
    await feed.pollCurrentWorkspaceChangeFeed()
    server.requests = []
    server.edit({ upsert: { api: 'API at 501' }, remove: ['db'] })
    server.edit({ diagrams: { main: 'Main at 502' } })
    await feed.pollCurrentWorkspaceChangeFeed()
    await feed.pollCurrentWorkspaceChangeFeed()
    expect(await copy()).toEqual(server.truth())
    expect(server.requests).not.toContain('/api/model/cache/objects')
  })

  it('replaces a copy taken at 500, followed to 900, when the server is restored at 500', async () => {
    // The number the replacement needs is the one the active copy is stored at.
    await availability.removeWorkspaceOfflineCopy()
    server.restore(backup)
    await availability.makeWorkspaceAvailableOffline()
    server.edit({ upsert: { api: 'API at 501', ghost: 'Undone by the restore' }, remove: ['db'] })
    await feed.pollCurrentWorkspaceChangeFeed()
    const old = server.truth()
    expect(await copy()).toEqual(old)
    expect(await status()).toMatchObject({ serverGeneration: 501, lineage: { downloadedGeneration: 500 } })
    server.restore(backup)
    const seen: unknown[] = []
    server.before = async (pathname) => { if (pathname === '/api/model/cache/diagrams') seen.push(await copy()) }
    await availability.makeWorkspaceAvailableOffline()
    expect(seen).toEqual([old])
    expect(await copy()).toEqual(server.truth())
    expect((await worker.queryDiagramList({ workspaceKey: WORKSPACE_KEY, limit: 60 })).generation).toBe(500)
    server.requests = []
    await availability.makeWorkspaceAvailableOffline()
    expect(downloads()).toBe(0)
  })

  it('a second restore, in the middle of the replacement, starts it again', async () => {
    server.restore(backup)
    let done = false
    server.before = (pathname) => {
      if (pathname !== '/api/model/cache/diagrams' || done) return
      done = true
      // Same number, other content: only the mark tells them apart.
      server.restore({ ...backup, generation: 499, events: backup.events.slice(0, 499) })
      server.edit({ upsert: { api: 'API of the second restore' } })
    }
    await feed.pollCurrentWorkspaceChangeFeed()
    expect(done).toBe(true)
    expect(await copy()).toEqual(server.truth())
  })

  it('a render drawn before the restore is not served from the new copy', async () => {
    await worker.putDiagramRender({
      record: { workspaceKey: WORKSPACE_KEY, diagramId: 'phantom', generation: 880, payload: 'old', accountedBytes: 10, cachedAt: 1 },
    })
    const latest = () => worker.getDiagramRender({ workspaceKey: WORKSPACE_KEY, diagramId: 'phantom', allowLatest: true })
    expect(await latest()).not.toBeNull()
    server.restore(backup)
    await feed.pollCurrentWorkspaceChangeFeed()
    expect(await latest()).toBeNull()
  })

  it('a server that has not projected anything yet proves nothing, and never empties the copy', async () => {
    const old = server.truth()
    server.restore({ generation: 0, objects: new Map(), diagrams: new Map(), events: [] })
    await feed.pollCurrentWorkspaceChangeFeed()
    expect(await outdated()).toBe(false)
    await expect(availability.makeWorkspaceAvailableOffline()).rejects.toThrow()
    expect(await copy()).toEqual(old)
    expect(await outdated()).toBe(false)
  })

  it('a read model started again at 1, with no event there: replaced once, never in a loop', async () => {
    // What a version copy or a performance seed publishes.
    server.restore({ ...backup, generation: 1, events: [] })
    server.requests = []
    await feed.pollCurrentWorkspaceChangeFeed()
    expect(downloads()).toBe(1)
    expect(await copy()).toEqual(server.truth())
    for (let poll = 0; poll < 3; poll += 1) await feed.pollCurrentWorkspaceChangeFeed()
    server.edit({ upsert: { api: 'API at 2' } })
    for (let poll = 0; poll < 3; poll += 1) await feed.pollCurrentWorkspaceChangeFeed()
    expect(downloads()).toBe(1)
    expect(await outdated()).toBe(false)
    expect(await copy()).toEqual(server.truth())
    expect((await status()).lineage?.mark).toMatch(/^2:/)
  })

  it('a later full download at 900 holds nothing of the copy replaced at 900', async () => {
    server.restore(backup)
    await feed.pollCurrentWorkspaceChangeFeed()
    server.edit({ upsert: { fresh: 'Created after the restore' } })
    server.advanceTo(899, 'late')
    await feed.pollCurrentWorkspaceChangeFeed()
    // The replaced copy does not take room for ever.
    const kept = await rawStore('objects') as Array<{ generation: number }>
    expect(new Set(kept.map((row) => row.generation))).toEqual(new Set([(await status()).activeGeneration]))
    // Generation 900 again, announced by a reset without exact lists.
    server.advanceTo(900, 'late')
    Object.assign(server.state.events.at(-1)!, { change_kind: 'reset', payload: { scope: 'all' } })
    server.requests = []
    await feed.pollCurrentWorkspaceChangeFeed()
    expect(downloads()).toBe(1)
    expect(await copy()).toEqual(server.truth())
    expect(await outdated()).toBe(false)
  })

  it('a download started without a mark is not resumed once the server gives one', async () => {
    // By a build without marks, on the first history, at 900; no copy yet.
    await availability.removeWorkspaceOfflineCopy()
    server.marks = false
    let pages = 0
    server.before = (pathname) => {
      if (pathname === '/api/model/cache/objects' && (pages += 1) === 2) throw new TypeError('Failed to fetch')
    }
    await expect(availability.makeWorkspaceAvailableOffline()).rejects.toThrow('Failed to fetch')
    expect((await status()).offlineDownload?.objectCount).toBeGreaterThan(0)
    server.before = null
    server.marks = true
    server.restore(backup)
    server.advanceTo(900, 'late')
    await availability.makeWorkspaceAvailableOffline()
    expect(await copy()).toEqual(server.truth())
  })

  it('pages browsed at 900, then a first download when the restored server is back at 900', async () => {
    await availability.removeWorkspaceOfflineCopy()
    await worker.upsertObjects({
      workspaceKey: WORKSPACE_KEY, generation: 900,
      items: [{ id: 'ghost', kind: 'object', name: 'Undone by the restore', type: 'app', childCount: 0, searchText: 'ghost', payload: { id: 'ghost' } as never }],
    })
    await worker.activateGeneration({
      workspaceKey: WORKSPACE_KEY, generation: 900, serverGeneration: 900, coverage: 'working-set', preserveFull: true,
    })
    expect(await copy()).toHaveProperty('ghost')
    server.restore(backup)
    server.advanceTo(900, 'late')
    await availability.makeWorkspaceAvailableOffline()
    expect(await copy()).toEqual(server.truth())
  })

  it.each([900, 901, 950])('an increment written but not committed, then a restore at 900 seen at %i', async (seenAt) => {
    const at900 = server.backup()
    server.edit({ upsert: { api: 'API at 901, undone', ghost2: 'Undone too' } })
    const commit = vi.spyOn(worker, 'commitServerGeneration').mockRejectedValueOnce(new Error('closed'))
    await expect(feed.pollCurrentWorkspaceChangeFeed()).rejects.toThrow('closed')
    commit.mockRestore()
    // Control: the rows are there, the number is not.
    expect(await copy()).toMatchObject({ api: 'API at 901, undone' })
    expect((await status()).serverGeneration).toBe(900)
    server.restore(at900)
    server.advanceTo(seenAt, 'late')
    await feed.pollCurrentWorkspaceChangeFeed()
    expect(await copy()).toEqual(server.truth())
  })

  it('rows read ahead of their page, then a restore to that page', async () => {
    server.edit({ upsert: { api: 'API at 901' } })
    const at901 = server.backup()
    server.before = (pathname) => {
      if (pathname !== '/api/model/cache/objects/by-ids') return
      server.before = null
      server.edit({ upsert: { api: 'API at 902, undone' } })
    }
    await feed.pollCurrentWorkspaceChangeFeed()
    // Control: committed at 901 with a row of 902.
    expect((await status()).serverGeneration).toBe(901)
    expect(await copy()).toMatchObject({ api: 'API at 902, undone' })
    server.restore(at901)
    server.advanceTo(910, 'late')
    await feed.pollCurrentWorkspaceChangeFeed()
    expect(await copy()).toEqual(server.truth())
  })

  it('a restore while an increment is being read: none of its rows is written as if it were of the new history', async () => {
    server.edit({ upsert: { api: 'API at 901, undone' } })
    let reads = 0
    server.before = (pathname) => {
      // Between the rows and the question "how far has the server gone".
      if (pathname !== '/api/model/cache/changes' || (reads += 1) !== 2) return
      server.before = null
      server.restore(backup)
      server.advanceTo(950, 'late')
    }
    await feed.pollCurrentWorkspaceChangeFeed()
    expect(server.before).toBeNull()
    expect(await copy()).not.toMatchObject({ api: 'API at 901, undone' })
    await feed.pollCurrentWorkspaceChangeFeed()
    expect(await copy()).toEqual(server.truth())
  })

  /** The copy as an older build, without history marks, left it: stored under the generation. */
  async function madeByOlderBuild(): Promise<void> {
    const meta = await status()
    for (const name of ['objects', 'connections', 'diagramMembership', 'searchPostings']) {
      const rows = await rawStore(name) as Array<{ generation: number }>
      await rawStore(name, (store) => {
        store.clear()
        for (const row of rows) store.put({ ...row, generation: 900 })
      })
    }
    const { lineage: _lineage, ...older } = meta
    await rawStore('workspaceMeta', (store) => {
      store.put({ ...older, activeGeneration: 900, generationStats: { 900: meta.generationStats[meta.activeGeneration] } })
    })
  }

  it('a copy of an older build is replaced once caught up, without being called out of date', async () => {
    await madeByOlderBuild()
    server.edit({ upsert: { api: 'API at 901' } })
    const before = downloads()
    await feed.pollCurrentWorkspaceChangeFeed()
    expect(downloads()).toBe(before + 1)
    expect((await status()).activeGeneration).toBeGreaterThan(2 ** 40)
    expect(await copy()).toEqual(server.truth())
    await feed.pollCurrentWorkspaceChangeFeed()
    expect(downloads()).toBe(before + 1)
  })

  it.each(['no room for two copies', 'a server that never stands still'])(
    'a copy of an older build that cannot be replaced is still followed, and not downloaded at each poll (%s)', async (cause) => {
      await madeByOlderBuild()
      const { ModelReadCacheWorkerError } = await import('../modelQuery/workerClient')
      if (cause === 'no room for two copies') {
        vi.spyOn(worker, 'upsertDiagramManifests').mockRejectedValue(
          Object.assign(Object.create(ModelReadCacheWorkerError.prototype), { code: 'quota_exceeded', message: 'full' }))
      } else {
        server.before = (pathname) => {
          if (pathname === '/api/model/cache/diagrams') server.edit({ upsert: { late: `late ${server.requests.length}` } })
        }
      }
      let attempts = 0
      for (let round = 0; round < 6; round += 1) {
        server.edit({ upsert: { api: `API round ${round}` } })
        await feed.pollCurrentWorkspaceChangeFeed().catch(() => { attempts += 1 })
        await feed.pollCurrentWorkspaceChangeFeed().catch(() => { attempts += 1 })
        expect(await copy()).toEqual(server.truth())
      }
      // Control: it was tried, and the copy is still the old one.
      expect(attempts).toBe(1)
      expect((await status()).activeGeneration).toBe(900)
      expect(await outdated()).toBe(false)
      vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 6 * 60_000 })
      server.before = null
      vi.mocked(worker.upsertDiagramManifests).mockRestore?.()
      await feed.pollCurrentWorkspaceChangeFeed()
      expect((await status()).activeGeneration).toBeGreaterThan(2 ** 40)
      expect(await copy()).toEqual(server.truth())
    })

  it.each(['in the middle', 'little room from the start'])(
    'a replacement stopped for lack of room gives back what it took: the old copy still follows (%s)', async (moment) => {
      await madeByOlderBuild()
      const rows = async () => (await Promise.all(['objects', 'diagramMembership'].map((name) => rawStore(name))))
        .flat() as Array<{ generation: number }>
      const room = (await rows()).length + 2
      // The browser refuses any new row past `room`, whoever writes it.
      let stored = room - 2
      const put = IDBObjectStore.prototype.put
      let refused = 0
      vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, value, key) {
        if (moment === 'in the middle' && this.name === 'objects' && (value as { generation: number }).generation > 2 ** 40) {
          if (stored >= room) { refused += 1; throw new DOMException('full', 'QuotaExceededError') }
          stored += 1
        }
        // Full: not even the state of the download, until rows are given back.
        if (refused > 0 && !givenBack && this.name === 'workspaceMeta') throw new DOMException('full', 'QuotaExceededError')
        return put.call(this, value, key as IDBValidKey)
      })
      let givenBack = false
      const remove = IDBObjectStore.prototype.delete
      vi.spyOn(IDBObjectStore.prototype, 'delete').mockImplementation(function (this: IDBObjectStore, key) {
        if (this.name === 'objects') givenBack = true
        return remove.call(this, key)
      })
      const removeAt = IDBCursor.prototype.delete
      vi.spyOn(IDBCursor.prototype, 'delete').mockImplementation(function (this: IDBCursor) {
        if ((this.source as IDBObjectStore).name === 'objects') givenBack = true
        return removeAt.call(this)
      })
      if (moment === 'little room from the start') {
        Object.defineProperty(navigator, 'storage', {
          value: { estimate: async () => ({ usage: 999, quota: 1_000 }) }, configurable: true,
        })
      }
      const requests = () => server.requests.filter((pathname) => pathname === '/api/model/cache/objects').length
      await expect(feed.pollCurrentWorkspaceChangeFeed()).rejects.toThrow()
      const asked = requests()
      if (moment === 'in the middle') expect(refused).toBeGreaterThan(0)
      expect((await status()).offlineDownload).toMatchObject({ status: 'blocked-quota', phase: 'objects', objectCount: 0 })
      // Nothing of the attempt is left.
      expect(new Set((await rows()).map((row) => row.generation))).toEqual(new Set([900]))
      server.edit({ upsert: { api: 'API at 901', extra: 'one more' } })
      await feed.pollCurrentWorkspaceChangeFeed()
      expect(await copy()).toEqual(server.truth())
      expect(requests()).toBe(asked)
      expect(await outdated()).toBe(false)
    })

  it.each([
    ['two copies over half of the quota, with room left', { usage: 600 * 2 ** 20, quota: 1_000 * 2 ** 20 }],
    ['a browser that gives no quota', {}],
  ])('a reset still replaces the copy (%s)', async (_name, storage) => {
    Object.defineProperty(navigator, 'storage', { value: { estimate: async () => storage }, configurable: true })
    const meta = await status()
    // The copy alone is counted at half of what the browser allows.
    await rawStore('workspaceMeta', (store) => {
      store.put({ ...meta, generationStats: { [meta.activeGeneration]: {
        ...meta.generationStats[meta.activeGeneration], accountedBytes: { objects: 500 * 2 ** 20 } } } })
    })
    server.edit({ upsert: { api: 'API after a reset' } })
    const fetch = server.fetch
    mocks.apiFetch.mockImplementation(async (url: string) => {
      const response = await fetch(url)
      return url.includes('/cache/changes') ? new Response(JSON.stringify({ ...await response.json(), resetRequired: true })) : response
    })
    await feed.pollCurrentWorkspaceChangeFeed()
    expect(await copy()).toEqual(server.truth())
  })

  it.each(['after a restore', 'a copy of an older build', 'a change that needs a whole download'])(
    'a replacement the user abandons does not start again by itself (%s)', async (why) => {
      if (why === 'a copy of an older build') await madeByOlderBuild()
      else if (why === 'after a restore') server.restore(backup)
      const old = await copy()
      // Resets, then nothing the feed can apply one by one.
      const reset = () => {
        if (why !== 'a change that needs a whole download') return
        server.edit({ upsert: { api: 'API after a reset' } })
        const page = server.fetch
        mocks.apiFetch.mockImplementation(async (url: string) => {
          const response = await page(url)
          return url.includes('/cache/changes') ? new Response(JSON.stringify({ ...await response.json(), resetRequired: true })) : response
        })
      }
      reset()
      let left = false
      server.before = async (pathname) => {
        if (left || pathname !== '/api/model/cache/connections') return
        left = true
        // Control: a replacement was under way.
        expect((await status()).offlineDownload).toMatchObject({ status: 'running' })
        await availability.abandonWorkspaceOfflineDownload()
      }
      await expect(feed.pollCurrentWorkspaceChangeFeed()).rejects.toThrow()
      expect(left).toBe(true)
      expect((await status()).offlineDownload).toBeUndefined()
      const tried = server.requests.filter((pathname) => pathname === '/api/model/cache/objects').length
      vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 60 * 60_000 })
      for (let round = 0; round < 3; round += 1) await feed.pollCurrentWorkspaceChangeFeed()
      expect(server.requests.filter((pathname) => pathname === '/api/model/cache/objects')).toHaveLength(tried)
      // Still usable, and called out of date when it is.
      expect(await copy()).toEqual(old)
      expect(await outdated()).toBe(why !== 'a copy of an older build')
      // The user's own request, or the next load, replaces it.
      const next = why === 'after a restore' ? await openTab(plane) : null
      if (next) await next.feed.pollCurrentWorkspaceChangeFeed()
      else await availability.makeWorkspaceAvailableOffline()
      expect(await copy()).toEqual(server.truth())
      expect(await outdated()).toBe(false)
    })

  it('a pause keeps the pages of the download the user started, though a poll was waiting for it', async () => {
    server.restore(backup)
    const controller = new AbortController()
    let poll: Promise<unknown> | undefined
    server.before = async (pathname) => {
      if (poll || pathname !== '/api/model/cache/connections') return
      poll = feed.pollCurrentWorkspaceChangeFeed().then(() => 'done', () => 'rejected')
      await vi.waitFor(async () => expect(await outdated()).toBe(true))
      await new Promise((resolve) => { setTimeout(resolve, 20) })
      availability.stopAutomaticReplacement('pause')
      controller.abort()
    }
    await expect(availability.makeWorkspaceAvailableOffline({ signal: controller.signal })).rejects.toThrow()
    // Control: the poll had joined that download, and ends with it.
    expect(await poll).toBe('rejected')
    expect((await status()).offlineDownload).toMatchObject({ status: 'paused', phase: 'diagrams' })
    server.before = null
    server.requests = []
    await availability.makeWorkspaceAvailableOffline()
    expect(server.requests).not.toContain('/api/model/cache/connections')
    expect(await copy()).toEqual(server.truth())
  })

  it('a pause of a replacement the feed started keeps its pages too', async () => {
    server.restore(backup)
    server.before = (pathname) => {
      if (pathname === '/api/model/cache/connections') availability.stopAutomaticReplacement('pause')
    }
    await expect(feed.pollCurrentWorkspaceChangeFeed()).rejects.toThrow('Stopped by the user')
    expect((await status()).offlineDownload).toMatchObject({ status: 'paused', phase: 'diagrams' })
    server.before = null
    server.requests = []
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 60 * 60_000 })
    await feed.pollCurrentWorkspaceChangeFeed()
    expect(server.requests).toEqual(['/api/model/cache/changes'])
    await availability.makeWorkspaceAvailableOffline()
    expect(server.requests).not.toContain('/api/model/cache/connections')
    expect(await copy()).toEqual(server.truth())
  })

  it('a download the user asks for lets automatic replacements start again', async () => {
    availability.stopAutomaticReplacement('pause')
    await availability.makeWorkspaceAvailableOffline()
    server.restore(backup)
    await feed.pollCurrentWorkspaceChangeFeed()
    expect(await outdated()).toBe(false)
    expect(await copy()).toEqual(server.truth())
  })

  it('a reset whose download fails: the copy is called out of date until replaced', async () => {
    server.edit({ upsert: { api: 'API after a reset' } })
    const fetch = server.fetch
    mocks.apiFetch.mockImplementation(async (url: string) => {
      const response = await fetch(url)
      return url.includes('/cache/changes') ? new Response(JSON.stringify({ ...await response.json(), resetRequired: true })) : response
    })
    server.before = (pathname) => { if (pathname === '/api/model/cache/diagrams') throw new TypeError('network lost') }
    await expect(feed.pollCurrentWorkspaceChangeFeed()).rejects.toThrow('network lost')
    expect(await outdated()).toBe(true)
    server.before = null
    await feed.pollCurrentWorkspaceChangeFeed()
    expect(await outdated()).toBe(false)
    expect(await copy()).toEqual(server.truth())
  })

  it('a commit of an older tab does not make this copy skip a change', async () => {
    server.edit({ upsert: { api: 'API at 901' } })
    // The older build advances the number whatever copy it wrote under.
    const meta = await status()
    await rawStore('workspaceMeta', (store) => { store.put({ ...meta, serverGeneration: 901 }) })
    await feed.pollCurrentWorkspaceChangeFeed()
    expect(await copy()).toEqual(server.truth())
  })

  it('two tabs reading at different moments: the older rows never land over the newer ones', async () => {
    Object.defineProperty(navigator, 'locks', { value: fakeLocks(), configurable: true })
    const second = await openTab(plane)
    server.edit({ upsert: { api: 'API at 901' } })
    let entered = false
    server.before = async (pathname) => {
      // This tab has read 901; it is asking how far the server has gone.
      if (entered || pathname !== '/api/model/cache/changes' || !server.requests.includes('/api/model/cache/objects/by-ids')) return
      entered = true
      server.edit({ upsert: { api: 'API at 902' } })
      await second.feed.pollCurrentWorkspaceChangeFeed()
      expect(await copy()).toMatchObject({ api: 'API at 902' })
    }
    server.requests = []
    await feed.pollCurrentWorkspaceChangeFeed()
    expect(entered).toBe(true)
    expect(await copy()).toEqual(server.truth())
  })

  /** The copy as a server that gives no mark left it. */
  async function takenWithoutMarks(): Promise<void> {
    await availability.removeWorkspaceOfflineCopy()
    server.marks = false
    await availability.makeWorkspaceAvailableOffline()
  }
  const poll = (tab: Pick<Tab, 'feed'> = { feed }) => tab.feed.pollCurrentWorkspaceChangeFeed()
    .then(() => 'ok', (error: Error) => error.message)

  it('a server without marks: the rows of 901 never land over those another tab wrote for 902', async () => {
    await takenWithoutMarks()
    const second = await openTab(plane)
    server.edit({ upsert: { api: 'API at 901' } })
    const announce = worker.announceIncrement.bind(worker)
    let entered = false
    worker.announceIncrement = async (...args: Parameters<typeof announce>) => {
      worker.announceIncrement = announce
      entered = true
      server.edit({ upsert: { api: 'API at 902' } })
      expect(await poll(second)).toBe('ok')
      expect(await copy()).toMatchObject({ api: 'API at 902' })
      return announce(...args)
    }
    await poll()
    expect(entered).toBe(true)
    await poll()
    expect(await copy()).toEqual(server.truth())
  })

  it('a tab writing slowly: the other one waits, then writes the newer rows', async () => {
    Object.defineProperty(navigator, 'locks', { value: fakeLocks(), configurable: true })
    const second = await openTab(plane)
    server.edit({ upsert: { api: 'API at 901' } })
    const upsert = worker.upsertObjects.bind(worker)
    let other: Promise<string> | undefined
    worker.upsertObjects = async (...args: Parameters<typeof upsert>) => {
      worker.upsertObjects = upsert
      server.edit({ upsert: { api: 'API at 902' } })
      other = poll(second)
      for (let turn = 0; turn < 300; turn += 1) await new Promise((resolve) => { setImmediate(resolve) })
      return upsert(...args)
    }
    await poll()
    expect(await other).toBe('ok')
    await poll()
    await poll(second)
    expect(await copy()).toEqual(server.truth())
  })

  it('the worker refuses rows read from another number or another history, and never takes a mark back', async () => {
    const { activeGeneration, lineage } = await status()
    const ask = (input: { from?: number; readMark?: string; mark?: string; readUpTo?: number }) => worker.announceIncrement({
      workspaceKey: WORKSPACE_KEY, activeGeneration, from: 900, readMark: lineage!.mark, readUpTo: 905, mark: '905:5', ...input })
    expect(await ask({ from: 899 })).toEqual({ accepted: false })
    expect(await ask({ readMark: '900:1' })).toEqual({ accepted: false })
    expect((await status()).lineage?.mark).toBe(lineage!.mark)
    expect(await ask({})).toEqual({ accepted: true })
    expect(await ask({ readMark: '905:5', mark: '902:2', readUpTo: 902 })).toEqual({ accepted: true })
    expect((await status()).lineage).toMatchObject({ mark: '905:5', readUpTo: 905 })
  })

  it('the worker advances neither a copy called out of date nor a copy that was replaced', async () => {
    const old = (await status()).activeGeneration
    await worker.markCopyOutdated({ workspaceKey: WORKSPACE_KEY, activeGeneration: old })
    await worker.commitServerGeneration({ workspaceKey: WORKSPACE_KEY, serverGeneration: 950, activeGeneration: old })
    expect(await status()).toMatchObject({ serverGeneration: 900, lineage: { appliedGeneration: 900 } })
    await availability.makeWorkspaceAvailableOffline()
    server.restore(backup)
    await poll()
    // Control: another copy, at 500.
    expect((await status()).activeGeneration).not.toBe(old)
    await worker.commitServerGeneration({ workspaceKey: WORKSPACE_KEY, serverGeneration: 950, activeGeneration: old })
    expect(await status()).toMatchObject({ serverGeneration: 500, lineage: { appliedGeneration: 500 } })
  })

  it('rows read ahead of their page, then a server without marks that went back', async () => {
    await takenWithoutMarks()
    server.edit({ upsert: { api: 'API at 901' } })
    const at901 = server.backup()
    server.before = (pathname) => {
      if (pathname !== '/api/model/cache/objects/by-ids') return
      server.before = null
      server.edit({ upsert: { api: 'API at 902, undone' } })
      server.advanceTo(905)
    }
    await poll()
    // Control: committed at 901 with a row of 902.
    expect((await status()).serverGeneration).toBe(901)
    expect(await copy()).toMatchObject({ api: 'API at 902, undone' })
    server.restore(at901)
    server.advanceTo(903, 'late')
    await poll()
    expect(await copy()).toEqual(server.truth())
  })

  it('a copy already out of date is not replaced by a server that has projected nothing', async () => {
    const old = await copy()
    server.restore(backup)
    server.before = (pathname) => { if (pathname === '/api/model/cache/connections') throw new TypeError('network lost') }
    expect(await poll()).toBe('network lost')
    server.before = null
    expect(await outdated()).toBe(true)
    server.restore({ generation: 0, objects: new Map(), diagrams: new Map(), events: [] })
    server.requests = []
    for (let round = 1; round <= 3; round += 1) {
      vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 6 * 60_000 })
      await poll()
    }
    expect(server.requests).not.toContain('/api/model/cache/objects')
    expect(await copy()).toEqual(old)
  })

  it('a slower download never takes the copy back behind what another tab applied', async () => {
    server.edit({ upsert: { late: 'late at 901' } })
    const second = await openTab(plane)
    const complete = worker.completeOfflineDownload.bind(worker)
    let entered = false
    worker.completeOfflineDownload = async (...args: Parameters<typeof complete>) => {
      entered = true
      server.edit({ upsert: { api: 'API at 902' } })
      expect(await poll(second)).toBe('ok')
      expect(await copy()).toEqual(server.truth()) // Control.
      return complete(...args)
    }
    await availability.makeWorkspaceAvailableOffline().catch(() => undefined)
    expect(entered).toBe(true)
    expect(await copy()).toEqual(server.truth())
  })

  it('a server that cannot tell the history gives no mark to keep', async () => {
    server.marks = false
    server.advanceTo(905)
    await poll()
    // Control: at 905, with the mark of 900.
    expect(await status()).toMatchObject({ lineage: { appliedGeneration: 905, mark: expect.stringMatching(/^900:/) } })
    server.marks = true
    server.state.events = server.state.events.filter((event) => event.generation > 903)
    await poll()
    expect((await status()).lineage?.mark).toMatch(/^900:/)
  })

  it('no room left: a download another tab has taken over keeps its pages', async () => {
    server.restore(backup)
    const upsert = vi.spyOn(worker, 'upsertDiagramManifests').mockImplementationOnce(async () => {
      const meta = await status()
      await rawStore('workspaceMeta', (store) => { store.put({ ...meta, offlineDownload: { ...meta.offlineDownload!, ownerId: 'another tab' } }) })
      throw new DOMException('full', 'QuotaExceededError')
    })
    await poll()
    expect(upsert).toHaveBeenCalled()
    const job = (await status()).offlineDownload!
    expect(job).toMatchObject({ ownerId: 'another tab', phase: 'diagrams' })
    expect(job.objectCount).toBeGreaterThan(0)
    const rows = await rawStore('objects') as Array<{ generation: number }>
    expect(rows.filter((row) => row.generation === job.generation)).toHaveLength(job.objectCount)
  })

  it('a clock set back after a failure does not hold the next try', async () => {
    server.restore(backup)
    server.before = (pathname) => { if (pathname === '/api/model/cache/diagrams') throw new TypeError('network lost') }
    expect(await poll()).toBe('network lost')
    server.before = null
    server.edit({ upsert: { late: 'late' } }) // The interrupted download cannot resume at once.
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() - 60 * 60_000 })
    await poll()
    expect(await copy()).toEqual(server.truth())
  })

  it('room that runs short during a long replacement stops it, not only at its first page', async () => {
    server.restore(backup)
    server.edit({ upsert: Object.fromEntries(Array.from({ length: 30 }, (_, n) => [`more${n}`, `More ${n}`])) })
    let pages = 0
    Object.defineProperty(navigator, 'storage', {
      value: { estimate: async () => ({ usage: pages < 5 ? 100 : 999, quota: 1_000 }) }, configurable: true,
    })
    const fetch = server.fetch
    mocks.apiFetch.mockImplementation(async (url: string) => {
      const response = await fetch(url)
      if (!url.includes('/api/model/cache/objects?')) return response
      // One object a page.
      const at = Number(new URL(url, 'http://localhost').searchParams.get('after') ?? 0)
      const body = await response.json() as { items: unknown[] }
      pages += 1
      return new Response(JSON.stringify({ ...body, items: body.items.slice(at, at + 1), nextCursor: at + 1 < body.items.length ? String(at + 1) : null }))
    })
    const old = await copy()
    expect(await poll()).toBe('Not enough room for a second copy')
    expect(pages).toBeGreaterThan(5)
    expect(await copy()).toEqual(old)
    expect((await status()).offlineDownload).toMatchObject({ status: 'blocked-quota', objectCount: 0 })
  })

  it('a copy removed then downloaded again never takes the key of the removed one', async () => {
    const removed = (await status()).activeGeneration
    await availability.removeWorkspaceOfflineCopy()
    await availability.makeWorkspaceAvailableOffline()
    expect((await status()).activeGeneration).toBeGreaterThan(removed)
  })

  it('no room to put the documents in place: the replaced rows go first, and the feed goes on', async () => {
    server.restore(backup)
    const publish = vi.spyOn(worker, 'documentsPublished').mockRejectedValueOnce(new DOMException('full', 'QuotaExceededError'))
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    await expect(feed.pollCurrentWorkspaceChangeFeed()).rejects.toThrow('full')
    const keys = async () => new Set((await rawStore('objects') as Array<{ generation: number }>).map((row) => row.generation))
    // Control: promoted, both copies on disk, the documents pending.
    expect((await keys()).size).toBe(2)
    expect((await status()).lineage?.stagedDocuments).toBeDefined()
    publish.mockImplementationOnce(async () => { throw new DOMException(`${(await keys()).size} copy`, 'QuotaExceededError') })
    await expect(feed.pollCurrentWorkspaceChangeFeed()).rejects.toThrow('1 copy')
    publish.mockRestore()
    await feed.pollCurrentWorkspaceChangeFeed()
    expect((await status()).lineage?.stagedDocuments).toBeUndefined()
    expect(await copy()).toEqual(server.truth())
  })

  it('a diagram drawn from the copy gives the live updates a number the server can reach', async () => {
    const record = await worker.buildDiagramRender({ workspaceKey: WORKSPACE_KEY, diagramId: 'main' })
    expect(record?.payload).toMatchObject({ workspaceGeneration: 900 })
  })

  it('a server gone back to a build without marks: every page is read once, and a mark is taken again later', async () => {
    expect((await status()).lineage?.mark).toMatch(/^900:/)
    server.marks = false
    server.advanceTo(1_150, 'late')
    const pages = () => server.requests.filter((pathname) => pathname === '/api/model/cache/changes').length
    server.requests = []
    server.before = () => { if (pages() > 20) throw new Error('the feed does not advance') }
    await feed.pollCurrentWorkspaceChangeFeed()
    // Three pages; after each, how far the server has gone since.
    expect(pages()).toBe(6)
    expect(await copy()).toEqual(server.truth())
    server.requests = []
    await feed.pollCurrentWorkspaceChangeFeed()
    expect(server.requests).toEqual(['/api/model/cache/changes'])
    server.marks = true
    await feed.pollCurrentWorkspaceChangeFeed()
    expect((await status()).lineage?.mark).toMatch(/^1150:/)
  })

  describe('the documents of the diagrams', () => {
    type Doc = { layouts: Record<string, number> }
    const sent = (documentId: string, doc: A.Doc<Doc>) => ({
      docUrl: `automerge:${documentId}`, doc: btoa(String.fromCharCode(...A.save(doc))),
    })
    /** What a diagram opens with in this browser, by a tab that has just started. */
    async function opened(documentId: string): Promise<Record<string, number>> {
      const { LocalDocumentStorage } = await import('../automerge/localDocumentStorage')
      const { accountDatabaseName } = await import('../auth/accountNamespace')
      const storage = new LocalDocumentStorage(accountDatabaseName('maplespire-automerge'))
      const doc = (await storage.loadRange([documentId]))
        .reduce((all, { data }) => A.loadIncremental(all, data!), A.init<Doc>())
      return { ...doc.layouts }
    }
    const stagedKeys = async () => {
      const { accountDatabaseName } = await import('../auth/accountNamespace')
      return ((await rawStore('documents', undefined, accountDatabaseName('maplespire-automerge'))) as Array<{ key: string[] }>)
        .map(({ key }) => key).filter(([first]) => first === 'offline-copy-staged')
    }
    let documentId: string
    let at500: A.Doc<Doc>

    beforeEach(async () => {
      const { generateAutomergeUrl, parseAutomergeUrl } = await import('@automerge/automerge-repo')
      ;({ documentId } = parseAutomergeUrl(generateAutomergeUrl()))
      at500 = A.from<Doc>({ layouts: { a: 500 } })
      server.docs.set('main', sent(documentId, A.change(A.clone(at500), (doc) => { doc.layouts.a = 900 })))
      await availability.removeWorkspaceOfflineCopy()
      await availability.makeWorkspaceAvailableOffline()
      expect(await opened(documentId)).toEqual({ a: 900 })
      server.restore(backup)
      server.docs.set('main', sent(documentId, at500))
    })

    it('an interrupted replacement leaves them as the old copy has them', async () => {
      const old = await copy()
      // Every page has arrived; only the last check of the server fails.
      let pages = 0
      server.before = (pathname) => {
        if (pathname === '/api/model/cache/objects' && (pages += 1) === 2) throw new TypeError('Failed to fetch')
      }
      await expect(feed.pollCurrentWorkspaceChangeFeed()).rejects.toThrow('Failed to fetch')
      // Control: the document of the new copy is here, and waits.
      expect(await stagedKeys()).toHaveLength(1)
      expect(await copy()).toEqual(old)
      expect(await opened(documentId)).toEqual({ a: 900 })

      server.before = null
      await feed.pollCurrentWorkspaceChangeFeed()
      expect(await copy()).toEqual(server.truth())
      expect(await opened(documentId)).toEqual({ a: 500 })
      expect(await stagedKeys()).toEqual([])
      expect((await status()).lineage?.stagedDocuments).toBeUndefined()
    })

    it('a tab closed right after the replacement: the next one puts them in place, offline too', async () => {
      const { LocalDocumentStorage } = await import('../automerge/localDocumentStorage')
      const publish = vi.spyOn(LocalDocumentStorage.prototype, 'publishStagedDocuments')
        .mockRejectedValue(new Error('closed'))
      await expect(feed.pollCurrentWorkspaceChangeFeed()).rejects.toThrow('closed')
      publish.mockRestore()
      expect(await copy()).toEqual(server.truth())
      expect((await status()).lineage?.stagedDocuments).toBeDefined()

      vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
      server.requests = []
      await feed.pollCurrentWorkspaceChangeFeed()
      expect(server.requests).toEqual([])
      expect(await opened(documentId)).toEqual({ a: 500 })
      expect((await status()).lineage?.stagedDocuments).toBeUndefined()
    })

    it('a replacement stopped for lack of room leaves nothing staged', async () => {
      const { ModelReadCacheWorkerError } = await import('../modelQuery/workerClient')
      let during = 0
      vi.spyOn(worker, 'upsertDiagramManifests').mockImplementationOnce(async () => {
        during = (await stagedKeys()).length
        throw Object.assign(Object.create(ModelReadCacheWorkerError.prototype), { code: 'quota_exceeded', message: 'full' })
      })
      await expect(feed.pollCurrentWorkspaceChangeFeed()).rejects.toMatchObject({ code: 'quota_exceeded' })
      expect(during).toBeGreaterThan(0)
      expect(await stagedKeys()).toEqual([])
      // Begun again from the first page, it completes.
      await availability.makeWorkspaceAvailableOffline()
      expect(await copy()).toEqual(server.truth())
    })

    it('removing the copy, or a second restore, leaves nothing staged', async () => {
      let pages = 0
      const fail = (pathname: string) => {
        if (pathname === '/api/model/cache/objects' && (pages += 1) === 2) throw new TypeError('Failed to fetch')
      }
      server.before = fail
      await expect(feed.pollCurrentWorkspaceChangeFeed()).rejects.toThrow('Failed to fetch')
      const [first] = await stagedKeys()
      // Another target: the first stage is abandoned.
      server.edit({ upsert: { api: 'API at 501' } })
      pages = 0
      await expect(availability.makeWorkspaceAvailableOffline()).rejects.toThrow('Failed to fetch')
      const second = await stagedKeys()
      expect(second).toHaveLength(1)
      expect(second[0]).not.toEqual(first)
      await availability.removeWorkspaceOfflineCopy()
      expect(await stagedKeys()).toEqual([])
    })
  })

  it('a partial working set ahead of a restored server does not block the download', async () => {
    await availability.removeWorkspaceOfflineCopy()
    await worker.activateGeneration({ workspaceKey: WORKSPACE_KEY, generation: 900, serverGeneration: 900, coverage: 'working-set' })
    server.restore(backup)
    await availability.makeWorkspaceAvailableOffline()
    expect(await copy()).toEqual(server.truth())
  })

  it('a server without marks: a lower generation is still enough', async () => {
    server.marks = false
    server.restore(backup)
    await feed.pollCurrentWorkspaceChangeFeed()
    expect(await copy()).toEqual(server.truth())
  })

  it('a copy without a mark takes one, then a server gone past it is detected', async () => {
    server.marks = false
    await availability.removeWorkspaceOfflineCopy()
    await availability.makeWorkspaceAvailableOffline()
    expect((await status()).lineage?.mark).toBeUndefined()
    server.marks = true
    await feed.pollCurrentWorkspaceChangeFeed()
    expect((await status()).lineage?.mark).toMatch(/^900:\d+$/)
    server.restore(backup)
    server.advanceTo(905, 'late')
    await feed.pollCurrentWorkspaceChangeFeed()
    expect(await copy()).toEqual(server.truth())
  })

  it('a copy promoted by a tab of the delivered version is replaced, and not called out of date', async () => {
    server.restore(backup)
    server.before = (pathname) => { if (pathname === '/api/model/cache/diagrams') throw new TypeError('network lost') }
    await expect(feed.pollCurrentWorkspaceChangeFeed()).rejects.toThrow()
    server.before = null
    expect(await outdated()).toBe(true)
    // What that build writes when it completes at 905: every field it knows,
    // the ones it does not know carried over as they were.
    const [meta] = await rawStore('workspaceMeta') as Array<Record<string, unknown>>
    await rawStore('workspaceMeta', (store) => {
      store.put({ ...meta, activeGeneration: 905, serverGeneration: 905, coverage: 'full', completedAt: 2, offlineDownload: undefined })
    })
    expect(await outdated()).toBe(false)
    server.advanceTo(905, 'late')
    await feed.pollCurrentWorkspaceChangeFeed()
    expect(await outdated()).toBe(false)
    expect((await status()).activeGeneration).toBeGreaterThan(2 ** 40)
    expect((await status()).lineage).toMatchObject({ downloadedGeneration: 905, mark: expect.stringMatching(/^905:/) })
    expect(await copy()).toEqual(server.truth())
  })

  it('a tab of the delivered version commits past the mark: the changes are read again from the mark', async () => {
    server.edit({ upsert: { api: 'API at 901' } })
    const [meta] = await rawStore('workspaceMeta') as Array<Record<string, unknown>>
    // It committed 901 after writing the rows under a copy no longer active.
    await rawStore('workspaceMeta', (store) => { store.put({ ...meta, serverGeneration: 901 }) })
    expect(await copy()).not.toEqual(server.truth())
    await feed.pollCurrentWorkspaceChangeFeed()
    expect(await copy()).toEqual(server.truth())
  })
})
