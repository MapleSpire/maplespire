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

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_WORKSPACE_REF, setActiveWorkspaceRef } from '../automerge/workspace'

const mocks = vi.hoisted(() => ({
  apiFetch: vi.fn(),
  storageStatus: vi.fn(),
  upsertObjects: vi.fn(),
  upsertConnections: vi.fn(),
  upsertDiagramManifests: vi.fn(),
  deleteEntities: vi.fn(),
  commitServerGeneration: vi.fn(),
  markCopyOutdated: vi.fn(),
  announceIncrement: vi.fn(),
  replaceWorkspaceOfflineCopy: vi.fn(),
  listDiagramManifestIds: vi.fn(),
}))

vi.mock('../api/http', () => ({ apiFetch: mocks.apiFetch, workspaceApiFetch: mocks.apiFetch }))
vi.mock('../offline/workspaceOfflineAvailability', () => ({
  automaticReplacementStopped: () => false,
  replaceWorkspaceOfflineCopy: mocks.replaceWorkspaceOfflineCopy,
}))
vi.mock('./modelReadCacheBootstrap', () => ({
  publishPendingDocuments: async (meta: unknown) => meta,
  dropReplacedCopies: async () => undefined,
}))
vi.mock('./workerClient', () => ({
  getModelReadCacheWorker: () => ({
    storageStatus: mocks.storageStatus,
    upsertObjects: mocks.upsertObjects,
    upsertConnections: mocks.upsertConnections,
    upsertDiagramManifests: mocks.upsertDiagramManifests,
    deleteEntities: mocks.deleteEntities,
    commitServerGeneration: mocks.commitServerGeneration,
    markCopyOutdated: mocks.markCopyOutdated,
    announceIncrement: mocks.announceIncrement,
    listDiagramManifestIds: mocks.listDiagramManifestIds,
  }),
}))
vi.mock('./tierFlag', () => ({ isServerReadModelEnabled: () => true }))

import {
  __resetModelReadCacheChangeFeedForTests,
  changedIdsSince,
  currentServerGeneration,
  installModelReadCacheChangeFeed,
  pollCurrentWorkspaceChangeFeed,
} from './modelReadCacheChangeFeed'
import { __resetModelIndexVersionForTest, modelIndexChangesSince, useModelIndexVersion } from './indexSync'
import { __setCopiedDocumentStoreForTest } from '../offline/copiedDiagramDocs'

const json = (value: unknown) => new Response(JSON.stringify(value), {
  status: 200,
  headers: { 'content-type': 'application/json' },
})

/** Above every server generation, like the key of any complete copy. */
const COPY_KEY = 2 ** 40 + 5

const fullMeta = {
  workspaceKey: 'large/v1',
  activeGeneration: COPY_KEY,
  serverGeneration: 10,
  coverage: 'full',
  pinned: true,
  lastAccessAt: 0,
  objectCount: 100,
  connectionCount: 200,
  accountedBytes: {},
  generationStats: {},
}

describe('incremental model read cache feed', () => {
  beforeEach(() => {
    __resetModelReadCacheChangeFeedForTests()
    __resetModelIndexVersionForTest()
    setActiveWorkspaceRef({ landscapeId: 'large', versionId: 'v1' })
    for (const mock of Object.values(mocks)) mock.mockReset()
    mocks.storageStatus.mockResolvedValue([fullMeta])
    mocks.upsertObjects.mockResolvedValue({ count: 1 })
    mocks.upsertConnections.mockResolvedValue({ count: 1 })
    mocks.deleteEntities.mockResolvedValue({ objectsDeleted: 1, connectionsDeleted: 1 })
    mocks.commitServerGeneration.mockResolvedValue(fullMeta)
    mocks.announceIncrement.mockResolvedValue({ accepted: true })
    mocks.replaceWorkspaceOfflineCopy.mockResolvedValue(undefined)
  })

  afterEach(() => setActiveWorkspaceRef(DEFAULT_WORKSPACE_REF))

  it('applies bounded changed rows, refreshes adjacent connections, then commits last', async () => {
    mocks.apiFetch.mockImplementation(async (url: string) => {
      const parsed = new URL(url, 'http://localhost')
      if (parsed.pathname === '/api/model/cache/changes') {
        // The increment, then how far the server has gone since.
        expect(['10', String(Number.MAX_SAFE_INTEGER)]).toContain(parsed.searchParams.get('afterGeneration'))
        return json({
          projectionGeneration: 12,
          events: [
            { generation: 11, kind: 'objects', upsertIds: ['o1'], deleteIds: ['o2'] },
            { generation: 12, kind: 'connections', upsertIds: ['c1'], deleteIds: ['c2'] },
          ],
          nextGeneration: 12,
          hasMore: false,
          resetRequired: false,
        })
      }
      if (parsed.pathname === '/api/model/cache/objects/by-ids') {
        return json({ projectionGeneration: 12, items: [{
          id: 'o1', kind: 'object', name: 'Checkout', type: 'app', parentId: null,
          childCount: 0, searchText: 'Checkout', payload: { id: 'o1', name: 'Checkout', type: 'app' },
        }] })
      }
      if (parsed.pathname === '/api/model/cache/connections/by-ids') {
        return json({ projectionGeneration: 12, items: [{
          connection: { id: 'c1', fromId: 'o1', toId: 'db' },
          fromName: 'Checkout', toName: 'DB', diagramCount: 1, flowCount: 0,
        }] })
      }
      if (parsed.pathname === '/api/model/cache/connections/by-endpoints') {
        return json({ projectionGeneration: 12, items: [{
          connection: { id: 'adjacent', fromId: 'o1', toId: 'queue' },
          fromName: 'Checkout', toName: 'Queue', diagramCount: 1, flowCount: 0,
        }], nextCursor: null })
      }
      return new Response('missing', { status: 404 })
    })

    await pollCurrentWorkspaceChangeFeed()

    expect(mocks.upsertObjects).toHaveBeenCalledWith(expect.objectContaining({
      workspaceKey: 'large/v1', generation: COPY_KEY,
      items: [expect.objectContaining({ id: 'o1', name: 'Checkout' })],
    }), undefined)
    expect(mocks.upsertConnections).toHaveBeenCalledWith(expect.objectContaining({
      workspaceKey: 'large/v1', generation: COPY_KEY,
      items: expect.arrayContaining([
        expect.objectContaining({ connection: expect.objectContaining({ id: 'c1' }) }),
        expect.objectContaining({ connection: expect.objectContaining({ id: 'adjacent' }) }),
      ]),
    }), undefined)
    expect(mocks.deleteEntities).toHaveBeenCalledWith({
      workspaceKey: 'large/v1', generation: COPY_KEY,
      objectIds: ['o2'], connectionIds: ['c2'], diagramIds: [],
      // Renders built offline from these rows are stale now: dropped.
      dropRenders: true,
    }, undefined)
    expect(mocks.commitServerGeneration).toHaveBeenCalledWith({
      workspaceKey: 'large/v1', serverGeneration: 12, activeGeneration: COPY_KEY,
    }, undefined)
    expect(mocks.announceIncrement).toHaveBeenCalledWith({
      workspaceKey: 'large/v1', activeGeneration: COPY_KEY, from: 10, readMark: undefined, readUpTo: 12,
    }, undefined)
    expect(mocks.announceIncrement.mock.invocationCallOrder[0])
      .toBeLessThan(mocks.upsertObjects.mock.invocationCallOrder[0])
    expect(mocks.commitServerGeneration.mock.invocationCallOrder[0])
      .toBeGreaterThan(mocks.deleteEntities.mock.invocationCallOrder[0])
    expect(useModelIndexVersion.getState().version).toBe(1)
    // The revision names what it touched, so a consumer holding other
    // entities (an inline expansion) need not re-read.
    const change = modelIndexChangesSince(0)
    expect([...change!.objectIds].sort()).toEqual(['o1', 'o2'])
    expect([...change!.connectionIds].sort()).toEqual(['c1', 'c2'])
  })

  it('applies an exact reset precisely — manifests by id, vanished rows deleted — and does not rebuild', async () => {
    const requested: string[] = []
    mocks.upsertDiagramManifests.mockResolvedValue({ count: 1 })
    mocks.apiFetch.mockImplementation(async (url: string) => {
      const parsed = new URL(url, 'http://localhost')
      requested.push(`${parsed.pathname}?${parsed.searchParams.get('ids') ?? ''}`)
      if (parsed.pathname === '/api/model/cache/changes') {
        return json({
          projectionGeneration: 11,
          events: [{
            generation: 11, kind: 'reset', scope: 'all',
            exact: {
              diagrams: { upsertIds: ['d1', 'gone'], deleteIds: ['d9'] },
              connections: { upsertIds: ['c1'], deleteIds: [] },
            },
          }],
          nextGeneration: 11,
          hasMore: false,
          resetRequired: false,
        })
      }
      if (parsed.pathname === '/api/model/cache/diagrams/by-ids') {
        return json({ projectionGeneration: 11, items: [
          { diagramId: 'd1', objectIds: ['o1'], connectionIds: ['c1'], groupIds: [] },
        ] })
      }
      if (parsed.pathname === '/api/model/cache/connections/by-ids') {
        return json({ projectionGeneration: 11, items: [{
          connection: { id: 'c1', fromId: 'o1', toId: 'db' },
          fromName: 'Checkout', toName: 'DB', diagramCount: 2, flowCount: 0,
        }] })
      }
      return new Response('missing', { status: 404 })
    })

    await pollCurrentWorkspaceChangeFeed()

    expect(mocks.replaceWorkspaceOfflineCopy).not.toHaveBeenCalled()
    expect(requested).toContain('/api/model/cache/diagrams/by-ids?d1,gone')
    expect(mocks.upsertDiagramManifests).toHaveBeenCalledWith({
      workspaceKey: 'large/v1', generation: COPY_KEY,
      items: [{ diagramId: 'd1', objectIds: ['o1'], connectionIds: ['c1'], groupIds: [] }],
    }, undefined)
    expect(mocks.upsertConnections).toHaveBeenCalledWith(expect.objectContaining({
      items: [expect.objectContaining({ diagramCount: 2 })],
    }), undefined)
    // `gone` was asked for and not returned: a newer deletion, a tombstone.
    expect(mocks.deleteEntities).toHaveBeenCalledWith(expect.objectContaining({
      diagramIds: expect.arrayContaining(['d9', 'gone']),
      dropRenders: true,
    }), undefined)
    expect(mocks.commitServerGeneration).toHaveBeenCalledWith({
      workspaceKey: 'large/v1', serverGeneration: 11, activeGeneration: COPY_KEY,
    }, undefined)
  })

  it('refuses a manifest page served behind the feed: nothing applied, nothing committed', async () => {
    mocks.apiFetch.mockImplementation(async (url: string) => {
      const parsed = new URL(url, 'http://localhost')
      if (parsed.pathname === '/api/model/cache/changes') {
        return json({
          projectionGeneration: 11,
          events: [{ generation: 11, kind: 'reset', scope: 'all', exact: { diagrams: { upsertIds: ['d1'], deleteIds: [] } } }],
          nextGeneration: 11, hasMore: false, resetRequired: false,
        })
      }
      if (parsed.pathname === '/api/model/cache/diagrams/by-ids') {
        // A replica that has not reached generation 11 yet.
        return json({ projectionGeneration: 10, items: [] })
      }
      return new Response('missing', { status: 404 })
    })
    await expect(pollCurrentWorkspaceChangeFeed()).rejects.toThrow(/behind/)
    expect(mocks.deleteEntities).not.toHaveBeenCalled()
    expect(mocks.commitServerGeneration).not.toHaveBeenCalled()
  })

  it('still rebuilds on a plain reset/all, the one without the exact lists', async () => {
    mocks.apiFetch.mockResolvedValue(json({
      projectionGeneration: 11,
      events: [{ generation: 11, kind: 'reset', scope: 'all' }],
      nextGeneration: 11,
      hasMore: false,
      resetRequired: false,
    }))
    await pollCurrentWorkspaceChangeFeed()
    expect(mocks.replaceWorkspaceOfflineCopy).toHaveBeenCalled()
    expect(mocks.commitServerGeneration).not.toHaveBeenCalled()
  })

  it('rebuilds a complete copy on a retained-history gap instead of guessing', async () => {
    mocks.apiFetch.mockResolvedValue(json({
      projectionGeneration: 40,
      events: [],
      nextGeneration: 10,
      hasMore: false,
      resetRequired: true,
    }))
    await pollCurrentWorkspaceChangeFeed()
    expect(mocks.replaceWorkspaceOfflineCopy).toHaveBeenCalledWith({
      signal: undefined,
      workspace: { landscapeId: 'large', versionId: 'v1' },
    })
    expect(mocks.commitServerGeneration).not.toHaveBeenCalled()
  })

  it('advances past a scoped reset without redownloading the complete workspace', async () => {
    // a `diagrams` reset re-reads the manifests (none here), never
    // the whole copy.
    mocks.listDiagramManifestIds.mockResolvedValue({ generation: 5, ids: [] })
    mocks.apiFetch.mockImplementation(async (url: string) => (new URL(url, 'http://localhost').pathname === '/api/model/cache/changes'
      ? json({
        projectionGeneration: 11,
        events: [{ generation: 11, kind: 'reset', scope: 'diagrams' }],
        nextGeneration: 11,
        hasMore: false,
        resetRequired: false,
      })
      : json({ projectionGeneration: 11, items: [], nextCursor: null })))

    await pollCurrentWorkspaceChangeFeed()

    expect(mocks.replaceWorkspaceOfflineCopy).not.toHaveBeenCalled()
    expect(mocks.commitServerGeneration).toHaveBeenCalledWith({
      workspaceKey: 'large/v1', serverGeneration: 11, activeGeneration: COPY_KEY,
    }, undefined)
  })

  it('does not consume the durable feed for a partial working set', async () => {
    mocks.storageStatus.mockResolvedValue([{ ...fullMeta, coverage: 'working-set', pinned: false }])
    await pollCurrentWorkspaceChangeFeed()
    expect(mocks.apiFetch).not.toHaveBeenCalled()
  })

  it('uses SSE as a wake-up and reconnects it when the workspace changes', async () => {
    vi.useFakeTimers()
    const sources: FakeEventSource[] = []
    class FakeEventSource {
      readonly listeners = new Map<string, Array<() => void>>()
      readonly close = vi.fn()
      readonly url: string
      readonly options?: EventSourceInit
      constructor(url: string, options?: EventSourceInit) {
        this.url = url
        this.options = options
        sources.push(this)
      }
      addEventListener(type: string, listener: EventListenerOrEventListenerObject): void {
        const callback = typeof listener === 'function' ? listener : () => listener.handleEvent(new Event(type))
        this.listeners.set(type, [...(this.listeners.get(type) ?? []), () => callback(new MessageEvent(type, {
          data: JSON.stringify({ generation: 10 }),
        }))])
      }
      emit(type: string): void {
        for (const listener of this.listeners.get(type) ?? []) listener()
      }
    }
    vi.stubGlobal('EventSource', FakeEventSource)
    mocks.apiFetch.mockImplementation(async () => json({
      projectionGeneration: 10,
      events: [],
      nextGeneration: 10,
      hasMore: false,
      resetRequired: false,
    }))

    const stop = installModelReadCacheChangeFeed()
    try {
      await vi.advanceTimersByTimeAsync(1_000)
      expect(sources).toHaveLength(1)
      expect(new URL(sources[0].url, 'http://localhost').searchParams.get('landscapeId')).toBe('large')
      expect(sources[0].options).toEqual({ withCredentials: true })
      expect(mocks.apiFetch).toHaveBeenCalledTimes(1)

      sources[0].emit('invalidate')
      await vi.waitFor(() => expect(mocks.apiFetch).toHaveBeenCalledTimes(2))

      setActiveWorkspaceRef({ landscapeId: 'other', versionId: 'v2' })
      expect(sources[0].close).toHaveBeenCalledOnce()
      await vi.waitFor(() => expect(sources).toHaveLength(2))
      expect(new URL(sources[1].url, 'http://localhost').searchParams.get('landscapeId')).toBe('other')
    } finally {
      stop()
      vi.useRealTimers()
      vi.unstubAllGlobals()
    }
  })

  it('does not reserve an SSE connection for an unpinned working set', async () => {
    vi.useFakeTimers()
    const sources: unknown[] = []
    class FakeEventSource {
      constructor() {
        sources.push(this)
      }
      addEventListener(): void {}
      close(): void {}
    }
    vi.stubGlobal('EventSource', FakeEventSource)
    mocks.storageStatus.mockResolvedValue([{ ...fullMeta, coverage: 'working-set', pinned: false }])

    const stop = installModelReadCacheChangeFeed()
    try {
      await vi.advanceTimersByTimeAsync(1_000)
      expect(sources).toHaveLength(0)
      expect(mocks.apiFetch).not.toHaveBeenCalled()
    } finally {
      stop()
      vi.useRealTimers()
      vi.unstubAllGlobals()
    }
  })
})

describe('the complete offline copy: the feed keeps the copy’s diagrams and their DiagramDocs', () => {
  const ID_A = '2j9knpCseyhnK8izDmLpGP5WMdZQ'
  const ID_B = '3fW2nSJwtAhPt2Q6jZp8Hk1u3K9X'
  const store = vi.fn(async (_id: string, _bytes: Uint8Array) => true)

  beforeEach(() => {
    __resetModelReadCacheChangeFeedForTests()
    setActiveWorkspaceRef({ landscapeId: 'large', versionId: 'v1' })
    for (const mock of Object.values(mocks)) mock.mockReset()
    store.mockReset()
    store.mockResolvedValue(true)
    __setCopiedDocumentStoreForTest(store)
    mocks.storageStatus.mockResolvedValue([fullMeta])
    mocks.upsertDiagramManifests.mockResolvedValue({ count: 1 })
    mocks.upsertObjects.mockResolvedValue({ count: 0 })
    mocks.upsertConnections.mockResolvedValue({ count: 0 })
    mocks.deleteEntities.mockResolvedValue({})
    mocks.commitServerGeneration.mockResolvedValue(fullMeta)
    mocks.announceIncrement.mockResolvedValue({ accepted: true })
  })

  afterEach(() => {
    __setCopiedDocumentStoreForTest(null)
    setActiveWorkspaceRef(DEFAULT_WORKSPACE_REF)
  })

  function serve(events: unknown[], byIds: (ids: string[]) => unknown[], pages?: unknown[][]) {
    const requested: URL[] = []
    mocks.apiFetch.mockImplementation(async (url: string) => {
      const parsed = new URL(url, 'http://localhost')
      requested.push(parsed)
      if (parsed.pathname === '/api/model/cache/changes') {
        return json({ projectionGeneration: 12, events, nextGeneration: 12, hasMore: false, resetRequired: false })
      }
      if (parsed.pathname === '/api/model/cache/diagrams/by-ids') {
        return json({ projectionGeneration: 12, items: byIds((parsed.searchParams.get('ids') ?? '').split(',')) })
      }
      if (parsed.pathname === '/api/model/cache/diagrams' && pages) {
        const index = Number(parsed.searchParams.get('after') ?? '0')
        return json({ projectionGeneration: 12, items: pages[index], nextCursor: index + 1 < pages.length ? String(index + 1) : null })
      }
      return json({ projectionGeneration: 12, items: [], nextCursor: null })
    })
    return requested
  }

  it('asks for the DiagramDocs, stores them, keeps none in the manifest, and re-asks for a DEFERRED one alone', async () => {
    const requested = serve(
      [{ generation: 12, kind: 'reset', scope: 'all', exact: { diagrams: { upsertIds: ['d1', 'd2'], deleteIds: [] } } }],
      (ids) => ids.length === 1
        ? [{ diagramId: 'd2', objectIds: [], connectionIds: [], groupIds: [], name: 'Two', docUrl: `automerge:${ID_B}`, doc: btoa('b') }]
        : [
          { diagramId: 'd1', objectIds: [], connectionIds: [], groupIds: [], name: 'One', docUrl: `automerge:${ID_A}`, doc: btoa('a') },
          { diagramId: 'd2', objectIds: [], connectionIds: [], groupIds: [], name: 'Two', docUrl: `automerge:${ID_B}`, docDeferred: true },
        ],
    )
    await pollCurrentWorkspaceChangeFeed()
    const byIds = requested.filter((url) => url.pathname === '/api/model/cache/diagrams/by-ids')
    expect(byIds.every((url) => url.searchParams.get('include') === 'docs')).toBe(true)
    expect(byIds.map((url) => url.searchParams.get('ids'))).toEqual(['d1,d2', 'd2'])
    expect(store.mock.calls.map(([id]) => id)).toEqual([ID_A, ID_B])
    const manifests = mocks.upsertDiagramManifests.mock.calls.flatMap(([input]) => input.items as Array<Record<string, unknown>>)
    expect(manifests.map((item) => item.diagramId)).toEqual(['d1', 'd2'])
    for (const item of manifests) {
      expect(item).not.toHaveProperty('doc')
      expect(item).not.toHaveProperty('docDeferred')
    }
    // A deferred document is never a deletion.
    expect(mocks.deleteEntities).toHaveBeenCalledWith(expect.objectContaining({ diagramIds: [] }), undefined)
  })

  it('a DiagramDoc that cannot be stored does not stop the page: the manifests land and the generation commits', async () => {
    store.mockRejectedValue(new DOMException('full', 'QuotaExceededError'))
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    serve(
      [{ generation: 12, kind: 'reset', scope: 'all', exact: { diagrams: { upsertIds: ['d1'], deleteIds: [] } } }],
      () => [{ diagramId: 'd1', objectIds: [], connectionIds: [], groupIds: [], name: 'One', docUrl: `automerge:${ID_A}`, doc: btoa('a') }],
    )
    await pollCurrentWorkspaceChangeFeed()
    expect(mocks.upsertDiagramManifests).toHaveBeenCalled()
    expect(mocks.commitServerGeneration).toHaveBeenCalledWith(expect.objectContaining({ serverGeneration: 12 }), undefined)
    expect(errors).toHaveBeenCalled()
    errors.mockRestore()
  })

  it('a STATIC-plane registry reset (scope diagrams, no ids) re-reads every manifest, deletes the gone, and fetches only the gained documents', async () => {
    mocks.listDiagramManifestIds.mockResolvedValue({ generation: 5, ids: ['kept', 'gone'] })
    const requested = serve(
      [{ generation: 12, kind: 'reset', scope: 'diagrams' }],
      (ids) => ids.map((id) => ({ diagramId: id, objectIds: [], connectionIds: [], groupIds: [], name: id, docUrl: `automerge:${ID_B}`, doc: btoa(id) })),
      [
        [{ diagramId: 'kept', objectIds: [], connectionIds: [], groupIds: [], name: 'Kept renamed', docUrl: `automerge:${ID_A}` }],
        [{ diagramId: 'new', objectIds: [], connectionIds: [], groupIds: [], name: 'Created after the copy', docUrl: `automerge:${ID_B}` }],
      ],
    )
    await pollCurrentWorkspaceChangeFeed()
    const manifests = mocks.upsertDiagramManifests.mock.calls.flatMap(([input]) => input.items as Array<Record<string, unknown>>)
    expect(manifests.map((item) => [item.diagramId, item.name])).toEqual([['kept', 'Kept renamed'], ['new', 'Created after the copy']])
    expect(mocks.deleteEntities).toHaveBeenCalledWith(expect.objectContaining({ diagramIds: ['gone'] }), undefined)
    // Only the diagram the copy did not have brings its document.
    expect(requested.filter((url) => url.pathname === '/api/model/cache/diagrams/by-ids').map((url) => url.searchParams.get('ids'))).toEqual(['new'])
    expect(store).toHaveBeenCalledTimes(1)
    expect(mocks.commitServerGeneration).toHaveBeenCalledWith(expect.objectContaining({ serverGeneration: 12 }), undefined)
  })
})

// What an SSE invalidation does not carry: which entities changed.
describe('changedIdsSince', () => {
  const workspace = { landscapeId: 'large', versionId: 'v1' }
  beforeEach(() => mocks.apiFetch.mockReset())

  it('unions the ids of one page of the change feed', async () => {
    mocks.apiFetch.mockImplementation(async () => json({
        projectionGeneration: 9,
        events: [
          { generation: 8, kind: 'objects', upsertIds: ['o1'], deleteIds: ['o2'] },
          { generation: 9, kind: 'connections', upsertIds: ['c1'], deleteIds: [] },
          { generation: 9, kind: 'objects', upsertIds: ['o1'], deleteIds: [] },
        ],
        nextGeneration: 9,
        hasMore: false,
        resetRequired: false,
      }))
    const change = await changedIdsSince(workspace, 7, 9)
    // (Other suites' timers may call the mock too: find THIS request.)
    const asked = mocks.apiFetch.mock.calls
      .map(([url]) => (typeof url === 'string' ? new URL(url, 'http://localhost') : null))
      .find((url) => url?.pathname === '/api/model/cache/changes')
    expect(asked?.searchParams.get('afterGeneration')).toBe('7')
    // One full page — the server's own maximum. A smaller page turns every
    // busier window into "unknown" (a slow re-read of every expansion).
    expect(asked?.searchParams.get('limit')).toBe('500')
    expect([...change!.objectIds].sort()).toEqual(['o1', 'o2'])
    expect(change!.connectionIds).toEqual(['c1'])
  })

  it('is unknown (null) past one page, on a reset, or on a history gap', async () => {
    const page = (over: Record<string, unknown>) => json({
      projectionGeneration: 9, events: [], nextGeneration: 9, hasMore: false, resetRequired: false, ...over,
    })
    mocks.apiFetch.mockResolvedValueOnce(page({ hasMore: true }))
    expect(await changedIdsSince(workspace, 7, 9)).toBeNull()
    mocks.apiFetch.mockResolvedValueOnce(page({ resetRequired: true }))
    expect(await changedIdsSince(workspace, 7, 9)).toBeNull()
    mocks.apiFetch.mockResolvedValueOnce(page({ events: [{ generation: 8, kind: 'reset', scope: 'groups' }] }))
    expect(await changedIdsSince(workspace, 7, 9)).toBeNull()
    mocks.apiFetch.mockResolvedValueOnce(page({ events: [{ generation: 8, kind: 'reset', scope: 'all' }] }))
    expect(await changedIdsSince(workspace, 7, 9)).toBeNull()
  })

  it('reads an exact reset as the ids it carries — a group rename is not "anything changed"', async () => {
    mocks.apiFetch.mockResolvedValueOnce(json({
      projectionGeneration: 9,
      events: [{
        generation: 9, kind: 'reset', scope: 'all',
        exact: {
          objects: { upsertIds: ['g1'], deleteIds: ['b'] },
          connections: { upsertIds: [], deleteIds: ['c0'] },
          diagrams: { upsertIds: ['d1'], deleteIds: [] },
        },
      }],
      nextGeneration: 9, hasMore: false, resetRequired: false,
    }))
    const change = await changedIdsSince(workspace, 8, 9)
    expect([...change!.objectIds].sort()).toEqual(['b', 'g1'])
    expect(change!.connectionIds).toEqual(['c0'])
  })

  // Reviewer lens: an empty page from a projection that has not reached the
  // announced generation read as "nothing changed" — lost for good.
  it('is unknown when the projection has not reached the announced generation', async () => {
    mocks.apiFetch.mockResolvedValueOnce(json({
      projectionGeneration: 8, events: [], nextGeneration: 8, hasMore: false, resetRequired: false,
    }))
    expect(await changedIdsSince(workspace, 7, 9)).toBeNull()
  })

  it('reads the current generation, asking past any generation', async () => {
    mocks.apiFetch.mockImplementation(async () => json({
      projectionGeneration: 42, events: [], nextGeneration: 42, hasMore: false, resetRequired: false,
    }))
    expect(await currentServerGeneration(workspace)).toBe(42)
    const asked = mocks.apiFetch.mock.calls
      .map(([url]) => (typeof url === 'string' ? new URL(url, 'http://localhost') : null))
      .find((url) => url?.pathname === '/api/model/cache/changes')
    expect(Number(asked?.searchParams.get('afterGeneration'))).toBe(Number.MAX_SAFE_INTEGER)
  })

  it('fails loudly on an HTTP error, so the caller can fall back', async () => {
    mocks.apiFetch.mockResolvedValueOnce(new Response('down', { status: 503 }))
    await expect(changedIdsSince(workspace, 7, 9)).rejects.toThrow(/503/)
  })
})
