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
 * Offline search says WHERE each nested result lives. Rows cached from a
 * snapshot or a tree page carry no breadcrumb: the worker builds it from the
 * cached C4 parent chain.
 */

import 'fake-indexeddb/auto'
import { IDBFactory, IDBKeyRange as FakeIDBKeyRange } from 'fake-indexeddb'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { C4Object } from '../types'
import type {
  ModelCachePage,
  ModelCacheSearchItem,
  ModelReadCacheCommandInput,
  ModelReadCacheResponse,
} from '../lib/modelQuery/modelReadCacheProtocol'
import type { CachedModelEntityInput } from '../lib/modelQuery/idbSchema'

const WORKSPACE = 'ls-path:v1'
const GENERATION = 1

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

function object(id: string, name: string, parentId?: string, extra: Partial<CachedModelEntityInput> = {}): CachedModelEntityInput {
  return {
    id, kind: 'object', name, type: 'app', parentId: parentId ?? null, childCount: 0, searchText: name,
    payload: { id, name, type: 'app', ...(parentId ? { parentId } : {}) } as unknown as C4Object,
    ...extra,
  }
}

const seed = (items: CachedModelEntityInput[]) =>
  send({ op: 'activateGeneration', workspaceKey: WORKSPACE, generation: GENERATION, serverGeneration: GENERATION, coverage: 'full' })
    .then(() => send({ op: 'upsertObjects', workspaceKey: WORKSPACE, generation: GENERATION, items }))

async function paths(query: string): Promise<Record<string, string>> {
  const page = await send<ModelCachePage<ModelCacheSearchItem>>({
    op: 'searchObjects', workspaceKey: WORKSPACE, query, after: null, limit: 50,
  })
  return Object.fromEntries(page.items.map((item) => [
    item.id, (item.breadcrumb ?? []).map((step) => step.name).join(' > '),
  ]))
}

beforeEach(async () => {
  globalThis.indexedDB = new IDBFactory()
  globalThis.IDBKeyRange = FakeIDBKeyRange
  await loadWorker()
})

afterEach(() => {
  vi.resetModules()
})

describe('offline search: where a result lives', () => {
  beforeEach(async () => {
    await seed([
      object('sys', 'Shop'),
      object('api', 'Orders API', 'sys'),
      object('cart', 'Needle cart', 'api'),
      object('pay', 'Needle pay', 'sys'),
      object('root', 'Needle root'),
    ])
  })

  it.each([['needle', 'a prefix match'], ['cart', 'a contains match']])('builds the path for %s (%s)', async (query) => {
    expect((await paths(query)).cart).toBe('Shop > Orders API')
  })

  it('gives each result its own path, and none to a root', async () => {
    expect(await paths('needle')).toEqual({ cart: 'Shop > Orders API', pay: 'Shop', root: '' })
  })

  it('builds it for the browse page too', async () => {
    expect((await paths('')).cart).toBe('Shop > Orders API')
  })

  it('follows a rename of an ancestor', async () => {
    await send({ op: 'upsertObjects', workspaceKey: WORKSPACE, generation: GENERATION, items: [object('api', 'Payments API', 'sys')] })
    expect((await paths('cart')).cart).toBe('Shop > Payments API')
  })

  it('keeps the path the server sent when the ancestors are not cached', async () => {
    await send({
      op: 'upsertObjects', workspaceKey: WORKSPACE, generation: GENERATION,
      items: [object('far', 'Needle far', 'gone', { breadcrumb: [{ id: 'top', name: 'Bank' }, { id: 'gone', name: 'Ledger' }] })],
    })
    expect((await paths('far')).far).toBe('Bank > Ledger')
  })

  it('never shows a partial path as a complete one', async () => {
    await send({
      op: 'upsertObjects', workspaceKey: WORKSPACE, generation: GENERATION,
      items: [object('mid', 'Orders', 'gone'), object('leaf', 'Needle leaf', 'mid')],
    })
    expect((await paths('leaf')).leaf).toBe('… > Orders')
  })

  it('takes the missing top from the server path and the cached names below it', async () => {
    await send({
      op: 'upsertObjects', workspaceKey: WORKSPACE, generation: GENERATION,
      items: [
        object('mid', 'New name', 'top'),
        object('leaf', 'Needle leaf', 'mid', { breadcrumb: [{ id: 'top', name: 'Bank' }, { id: 'mid', name: 'Old name' }] }),
      ],
    })
    expect((await paths('leaf')).leaf).toBe('Bank > New name')
  })

  it('leaves a group out of the path, as the server does', async () => {
    await send({
      op: 'upsertObjects', workspaceKey: WORKSPACE, generation: GENERATION,
      items: [
        { id: 'grp', kind: 'group', name: 'Boundary', type: 'group', parentId: null, childCount: 1, searchText: 'Boundary', payload: {} as C4Object },
        object('member', 'Needle member', 'grp'),
      ],
    })
    expect((await paths('member')).member).toBe('')
  })

  it('ends on a parent cycle instead of looping', async () => {
    await send({
      op: 'upsertObjects', workspaceKey: WORKSPACE, generation: GENERATION,
      items: [object('loop-a', 'Needle loop a', 'loop-b'), object('loop-b', 'Loop b', 'loop-a')],
    })
    expect((await paths('loop a'))['loop-a']).toBe('Loop b')
  })
})
