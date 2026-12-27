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

import 'fake-indexeddb/auto'
import { IDBFactory, IDBKeyRange as FakeIDBKeyRange } from 'fake-indexeddb'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { C4Object } from '../types'
import type {
  ModelCacheDiagramListPage,
  ModelCacheDiagramManifest,
  ModelReadCacheCommandInput,
  ModelReadCacheResponse,
} from '../lib/modelQuery/modelReadCacheProtocol'
import {
  MODEL_CACHE_STORES,
  MODEL_READ_CACHE_DB,
  type CachedDiagramManifestInput,
  type ModelCacheWorkspaceMeta,
} from '../lib/modelQuery/idbSchema'

/**
 * the Diagrams page answered by the COMPLETE offline copy,
 * through the REAL read-cache worker over an in-memory IndexedDB — the order,
 * search and filters of the server's `roDiagramListPage`, keyset pages, and
 * the one claim that matters: only a complete copy whose every manifest
 * carries its name may answer at all.
 */

const WORKSPACE = 'ls-offline:v1'
const GENERATION = 7

let nextId = 1
let responses = new Map<number, (response: ModelReadCacheResponse) => void>()
let workerScope: { onmessage: ((event: { data: unknown }) => void) | null }

async function loadWorker(): Promise<void> {
  vi.resetModules()
  responses = new Map()
  const scope = globalThis as unknown as {
    onmessage: ((event: { data: unknown }) => void) | null
    postMessage: (message: ModelReadCacheResponse) => void
  }
  scope.postMessage = (message) => {
    responses.get(message.id)?.(message)
    responses.delete(message.id)
  }
  await import('./modelReadCache.worker')
  workerScope = scope
}

function send<T>(command: ModelReadCacheCommandInput): Promise<T> {
  const id = nextId++
  return new Promise<T>((resolve, reject) => {
    responses.set(id, (response) => (response.ok ? resolve(response.result as T) : reject(new Error(response.error))))
    workerScope.onmessage!({ data: { ...command, id } })
  })
}

function manifest(id: string, name: string | undefined, extra: Partial<CachedDiagramManifestInput> = {}): CachedDiagramManifestInput {
  return {
    diagramId: id,
    objectIds: [`${id}-o1`, `${id}-o2`, `${id}-o3`, `${id}-o4`],
    connectionIds: [`${id}-c1`],
    groupIds: [],
    ...(name !== undefined ? { name } : {}),
    type: 'container',
    docUrl: `automerge:doc${id.replace(/[^a-z0-9]/gi, '')}`,
    ...extra,
  }
}

function list(extra: Partial<Extract<ModelReadCacheCommandInput, { op: 'queryDiagramList' }>> = {}) {
  return send<ModelCacheDiagramListPage>({ op: 'queryDiagramList', workspaceKey: WORKSPACE, limit: 60, ...extra })
}

async function seed(items: CachedDiagramManifestInput[], coverage: 'full' | 'working-set' = 'full'): Promise<void> {
  await send({ op: 'activateGeneration', workspaceKey: WORKSPACE, generation: GENERATION, serverGeneration: GENERATION, coverage })
  await send({ op: 'upsertDiagramManifests', workspaceKey: WORKSPACE, generation: GENERATION, items })
}

beforeEach(async () => {
  globalThis.indexedDB = new IDBFactory()
  globalThis.IDBKeyRange = FakeIDBKeyRange
  await loadWorker()
})

afterEach(() => {
  vi.resetModules()
})

describe('queryDiagramList — the Diagrams page from the complete copy', () => {
  it('lists every diagram in the server order (lower-cased name, then id), with counts', async () => {
    await seed([
      manifest('dg-3', 'beta'),
      manifest('dg-1', 'Alpha'),
      manifest('dg-2', 'alpha'),
      manifest('dg-0', 'Zeta', { domainId: 'dom-z', parentObjectId: 'sys-1', type: 'component' }),
    ])
    const page = await list()
    expect(page.listable).toBe(true)
    expect(page.coverage).toBe('full')
    expect(page.generation).toBe(GENERATION)
    expect(page.total).toBe(4)
    expect(page.items.map((item) => item.id)).toEqual(['dg-1', 'dg-2', 'dg-3', 'dg-0'])
    expect(page.items[3]).toMatchObject({
      id: 'dg-0', name: 'Zeta', type: 'component', domainId: 'dom-z', parentObjectId: 'sys-1',
      objectCount: 4, connectionCount: 1, groupCount: 0, previewObjectIds: ['dg-0-o1', 'dg-0-o2', 'dg-0-o3'],
    })
    expect(page.nextCursor).toBeNull()
  })

  it('pages with a keyset cursor until every diagram has been served exactly once', async () => {
    const items = Array.from({ length: 125 }, (_, index) => manifest(`dg-${String(index).padStart(3, '0')}`, `Diagram ${index % 10}`))
    await seed(items)
    const seen: string[] = []
    let after: string | null = null
    for (let pageIndex = 0; pageIndex < 10; pageIndex += 1) {
      const page: ModelCacheDiagramListPage = await list({ limit: 50, after })
      expect(page.total).toBe(125)
      seen.push(...page.items.map((item) => item.id))
      after = page.nextCursor
      if (!after) break
      expect(after.startsWith('offline-copy:')).toBe(true)
    }
    expect(seen).toHaveLength(125)
    expect(new Set(seen).size).toBe(125)
  })

  it('searches the name as the server does (a substring of the lower-cased name) and filters type and domain', async () => {
    await seed([
      manifest('dg-a', 'Payments Context', { type: 'context', domainId: 'pay' }),
      manifest('dg-b', 'Payments containers', { type: 'container', domainId: 'pay' }),
      manifest('dg-c', 'Ledger', { type: 'container', domainId: 'ledger' }),
    ])
    expect((await list({ query: '  PAYMENTS ' })).items.map((item) => item.id)).toEqual(['dg-b', 'dg-a'])
    expect((await list({ query: 'ments c' })).total).toBe(2)
    expect((await list({ type: 'container' })).items.map((item) => item.id)).toEqual(['dg-c', 'dg-b'])
    expect((await list({ domainId: 'ledger' })).items.map((item) => item.id)).toEqual(['dg-c'])
    expect((await list({ query: 'nothing' })).total).toBe(0)
  })

  it('an exact multiple of the page size ends with NO cursor (never a cursor to an empty page)', async () => {
    await seed(Array.from({ length: 100 }, (_, index) => manifest(`dg-${String(index).padStart(3, '0')}`, `N${index}`)))
    const first = await list({ limit: 50 })
    expect(first.nextCursor).not.toBeNull()
    const second = await list({ limit: 50, after: first.nextCursor })
    expect(second.items).toHaveLength(50)
    expect(second.nextCursor).toBeNull()
    expect((await list({ limit: 200 })).items).toHaveLength(100)
  })

  it('every probed id the copy holds is answered', async () => {
    await seed([manifest('dg-a', 'A'), manifest('dg-b', 'B'), manifest('dg-c', 'C')])
    expect((await list({ probeIds: ['dg-a', 'dg-b', 'dg-c'] })).probePresent.sort()).toEqual(['dg-a', 'dg-b', 'dg-c'])
  })

  it('lists the ACTIVE generation’s manifest ids (a static-plane reset diffs against them)', async () => {
    await seed([manifest('dg-a', 'A'), manifest('dg-b', 'B')])
    await send({ op: 'upsertDiagramManifests', workspaceKey: WORKSPACE, generation: GENERATION + 1, items: [manifest('dg-other', 'X')] })
    const answer = await send<{ generation: number; ids: string[] }>({ op: 'listDiagramManifestIds', workspaceKey: WORKSPACE })
    expect(answer).toEqual({ generation: GENERATION, ids: ['dg-a', 'dg-b'] })
  })

  it('answers which window ids the copy holds, whatever the filter', async () => {
    await seed([manifest('dg-a', 'A'), manifest('dg-b', 'B')])
    const page = await list({ query: 'a', probeIds: ['dg-b', 'dg-new'] })
    expect(page.probePresent).toEqual(['dg-b'])
  })

  it('a WORKING SET never answers: it is not the model', async () => {
    await seed([manifest('dg-a', 'A')], 'working-set')
    const page = await list()
    expect(page).toMatchObject({ listable: false, items: [], total: 0, coverage: 'working-set' })
  })

  it('a complete copy holding ONE manifest without its name (written before the complete offline copy) does not claim to list the model', async () => {
    await seed([manifest('dg-a', 'A'), manifest('dg-old', undefined)])
    const page = await list()
    expect(page).toMatchObject({ listable: false, items: [], total: 0 })
  })

  it('the thumbnails carry the first objects’ C4 types from the copy', async () => {
    await seed([manifest('dg-a', 'A')])
    await send({
      op: 'upsertObjects',
      workspaceKey: WORKSPACE,
      generation: GENERATION,
      items: [{
        id: 'dg-a-o2', kind: 'object', name: 'Store', type: 'store', parentId: null, childCount: 0,
        payload: { id: 'dg-a-o2', name: 'Store', type: 'store' } as unknown as C4Object,
      }],
    })
    const page = await list()
    expect(page.items[0].previewObjectTypes).toEqual(['', 'store', ''])
  })

  it('sees a write made AFTER the list was cached (the sorted list is not served stale)', async () => {
    await seed([manifest('dg-a', 'A')])
    expect((await list()).total).toBe(1)
    await send({ op: 'upsertDiagramManifests', workspaceKey: WORKSPACE, generation: GENERATION, items: [manifest('dg-b', 'B')] })
    expect((await list()).items.map((item) => item.id)).toEqual(['dg-a', 'dg-b'])
    await send({ op: 'deleteEntities', workspaceKey: WORKSPACE, generation: GENERATION, diagramIds: ['dg-a'] })
    expect((await list()).items.map((item) => item.id)).toEqual(['dg-b'])
  })

  it('a same-length RENAME through this worker is seen (the write clears the sorted list)', async () => {
    await seed([manifest('dg-a', 'Aaa')])
    expect((await list()).items[0].name).toBe('Aaa')
    // Same byte count: the meta key alone would not move.
    await send({ op: 'upsertDiagramManifests', workspaceKey: WORKSPACE, generation: GENERATION, items: [manifest('dg-a', 'Bbb')] })
    expect((await list()).items[0].name).toBe('Bbb')
  })

  it('a write by ANOTHER tab (straight to IndexedDB, the meta moved) is seen too', async () => {
    await seed([manifest('dg-a', 'Aaa')])
    expect((await list()).items[0].name).toBe('Aaa')
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(MODEL_READ_CACHE_DB)
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction([MODEL_CACHE_STORES.diagramMembership, MODEL_CACHE_STORES.workspaceMeta], 'readwrite')
        tx.objectStore(MODEL_CACHE_STORES.diagramMembership).put({
          ...manifest('dg-a', 'Bbb'), workspaceKey: WORKSPACE, generation: GENERATION, entityId: '__manifest__', accountedBytes: 1,
        })
        const metas = tx.objectStore(MODEL_CACHE_STORES.workspaceMeta)
        const read = metas.get(WORKSPACE)
        read.onsuccess = () => {
          const meta = read.result as ModelCacheWorkspaceMeta
          metas.put({ ...meta, serverGeneration: meta.serverGeneration + 1 })
        }
        tx.oncomplete = () => resolve()
        tx.onerror = () => reject(tx.error)
      })
    } finally {
      db.close()
    }
    expect((await list()).items[0].name).toBe('Bbb')
  })

  it('a malformed cursor is refused, never read as "from the start"', async () => {
    await seed([manifest('dg-a', 'A')])
    await expect(list({ after: 'not-ours' })).rejects.toThrow(/cursor/i)
  })
})

describe('getDiagramManifest — an offline open outside the window', () => {
  it('serves the stored manifest of a complete copy, without bookkeeping fields', async () => {
    await seed([manifest('dg-a', 'A', { parentObjectId: 'sys-1' })])
    const answer = await send<ModelCacheDiagramManifest>({ op: 'getDiagramManifest', workspaceKey: WORKSPACE, diagramId: 'dg-a' })
    expect(answer.coverage).toBe('full')
    expect(answer.manifest).toEqual(manifest('dg-a', 'A', { parentObjectId: 'sys-1' }))
    expect((await send<ModelCacheDiagramManifest>({ op: 'getDiagramManifest', workspaceKey: WORKSPACE, diagramId: 'dg-x' })).manifest).toBeNull()
  })

  it('a working set serves nothing', async () => {
    await seed([manifest('dg-a', 'A')], 'working-set')
    expect((await send<ModelCacheDiagramManifest>({ op: 'getDiagramManifest', workspaceKey: WORKSPACE, diagramId: 'dg-a' })).manifest).toBeNull()
  })
})

describe('the copy keeps no DiagramDoc bytes and dates itself', () => {
  async function rawManifest(id: string): Promise<Record<string, unknown> | undefined> {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(MODEL_READ_CACHE_DB)
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
    try {
      return await new Promise((resolve, reject) => {
        const request = db.transaction(MODEL_CACHE_STORES.diagramMembership).objectStore(MODEL_CACHE_STORES.diagramMembership)
          .get([WORKSPACE, GENERATION, id, '__manifest__'])
        request.onsuccess = () => resolve(request.result as Record<string, unknown> | undefined)
        request.onerror = () => reject(request.error)
      })
    } finally {
      db.close()
    }
  }

  it('drops a `doc` travelling beside a manifest', async () => {
    await seed([{ ...manifest('dg-a', 'A'), doc: 'AAAA' } as CachedDiagramManifestInput])
    const stored = await rawManifest('dg-a')
    expect(stored).toBeDefined()
    expect(stored).not.toHaveProperty('doc')
  })

  it('a completed download stamps `completedAt`; a later working-set generation clears it', async () => {
    const before = Date.now()
    const { offlineDownload } = await send<ModelCacheWorkspaceMeta>({ op: 'beginOfflineDownload', workspaceKey: WORKSPACE, serverGeneration: GENERATION, pinned: true, ownerId: 'owner' })
    await send({
      op: 'upsertDiagramManifests', workspaceKey: WORKSPACE, generation: offlineDownload!.generation, items: [manifest('dg-a', 'A')],
      downloadCheckpoint: {
        ownerId: 'owner', generation: offlineDownload!.generation, expectedPhase: 'objects', expectedCursor: null,
        phase: 'verifying', nextCursor: null, objectCount: 0, connectionCount: 0, diagramCount: 1,
      },
    })
    const meta = await send<ModelCacheWorkspaceMeta>({ op: 'completeOfflineDownload', workspaceKey: WORKSPACE, ownerId: 'owner', generation: offlineDownload!.generation })
    expect(meta.coverage).toBe('full')
    expect(meta.completedAt).toBeGreaterThanOrEqual(before)
    const page = await list()
    // The server's number, not the key.
    expect(page.generation).toBe(GENERATION)
    expect(page.completedAt).toBe(meta.completedAt)

    const next = await send<ModelCacheWorkspaceMeta>({
      op: 'activateGeneration', workspaceKey: WORKSPACE, generation: GENERATION + 1, serverGeneration: GENERATION + 1, coverage: 'working-set',
    })
    expect(next.completedAt).toBeUndefined()
    expect((await list()).listable).toBe(false)
  })
})
