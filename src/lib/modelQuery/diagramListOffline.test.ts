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

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { __setDiagramListFetchForTest } from './diagrams'
import {
  __setDiagramListCopyForTest,
  fetchDiagramListPageOrOfflineCopy,
  OFFLINE_COPY_CURSOR_PREFIX,
} from './diagramListOffline'
import type { ModelCacheDiagramListPage } from './modelReadCacheProtocol'

/**
 * the Diagrams page falls back to the complete copy when,
 * and only when, the SERVER does not respond — and it says where the page
 * came from, so the banner can tell "complete at G" from "partial".
 */

const serverPage = {
  total: 1, limit: 60, nextCursor: null, nextOffset: null,
  items: [{ id: 'dg-server', name: 'From the server', type: 'context' }],
}

function copyPage(extra: Partial<ModelCacheDiagramListPage> = {}): ModelCacheDiagramListPage {
  return {
    listable: true,
    coverage: 'full',
    generation: 42,
    completedAt: 1_764_000_000_000,
    total: 10_000,
    nextCursor: `${OFFLINE_COPY_CURSOR_PREFIX}next`,
    probePresent: ['dg-window'],
    items: [{
      id: 'dg-copy', name: 'From the copy', type: 'container', objectCount: 10, connectionCount: 4, groupCount: 0,
      previewObjectIds: ['o1'], previewObjectTypes: ['app'],
    }],
    ...extra,
  }
}

const copy = { queryDiagramList: vi.fn() }

function respond(status: number, body: unknown = {}, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } })
}

beforeEach(() => {
  copy.queryDiagramList.mockReset()
  copy.queryDiagramList.mockResolvedValue(copyPage())
  __setDiagramListCopyForTest(copy)
})

afterEach(() => {
  __setDiagramListCopyForTest(null)
  __setDiagramListFetchForTest(null)
})

describe('fetchDiagramListPageOrOfflineCopy', () => {
  it('asks the server first and, when it answers, never reads the copy', async () => {
    __setDiagramListFetchForTest(async () => respond(200, serverPage))
    const page = await fetchDiagramListPageOrOfflineCopy({ limit: 60 })
    expect(page.source).toBe('server')
    expect(page.items.map((item) => item.id)).toEqual(['dg-server'])
    expect(copy.queryDiagramList).not.toHaveBeenCalled()
  })

  it('answers from the COMPLETE copy when the server does not respond, stamped with its generation and date', async () => {
    __setDiagramListFetchForTest(async () => { throw new TypeError('Failed to fetch') })
    const page = await fetchDiagramListPageOrOfflineCopy({ limit: 60, query: ' pay ', type: 'container', domainId: 'd1', probeIds: ['dg-window', 'dg-new'] })
    expect(page.source).toBe('offline-copy')
    expect(page.offlineCopy).toEqual({ generation: 42, completedAt: 1_764_000_000_000 })
    expect(page.total).toBe(10_000)
    expect(page.items[0]).toMatchObject({ id: 'dg-copy', name: 'From the copy', type: 'container', objectCount: 10 })
    expect(page.nextCursor).toBe(`${OFFLINE_COPY_CURSOR_PREFIX}next`)
    expect(page.probePresent).toEqual(['dg-window'])
    expect(copy.queryDiagramList).toHaveBeenCalledWith(expect.objectContaining({
      query: 'pay', type: 'container', domainId: 'd1', after: null, probeIds: ['dg-window', 'dg-new'],
    }), expect.anything())
  })

  it('a gateway 502/503/504 for a dead backend counts as "does not respond"', async () => {
    for (const status of [502, 503, 504]) {
      __setDiagramListFetchForTest(async () => respond(status))
      expect((await fetchDiagramListPageOrOfflineCopy()).source).toBe('offline-copy')
    }
  })

  it('an answer from the server is never overruled by the copy: 500, a refusal, or our own retryable 503', async () => {
    for (const [status, headers] of [[500, {}], [403, {}], [401, {}], [503, { 'Retry-After': '2' }]] as const) {
      __setDiagramListFetchForTest(async () => respond(status, {}, headers))
      await expect(fetchDiagramListPageOrOfflineCopy()).rejects.toThrow(`HTTP ${status}`)
    }
    expect(copy.queryDiagramList).not.toHaveBeenCalled()
  })

  it('a cancelled request stays cancelled', async () => {
    const controller = new AbortController()
    __setDiagramListFetchForTest(async () => {
      controller.abort()
      throw new DOMException('Aborted', 'AbortError')
    })
    await expect(fetchDiagramListPageOrOfflineCopy({}, controller.signal)).rejects.toThrow(/Abort/)
    expect(copy.queryDiagramList).not.toHaveBeenCalled()
  })

  it('without a complete copy the ORIGINAL failure stands — the page keeps its partial window', async () => {
    const offline = new TypeError('Failed to fetch')
    __setDiagramListFetchForTest(async () => { throw offline })
    for (const answer of [copyPage({ listable: false, items: [], total: 0 }), copyPage({ coverage: 'working-set' })]) {
      copy.queryDiagramList.mockResolvedValueOnce(answer)
      await expect(fetchDiagramListPageOrOfflineCopy()).rejects.toBe(offline)
    }
    copy.queryDiagramList.mockRejectedValueOnce(new Error('worker down'))
    await expect(fetchDiagramListPageOrOfflineCopy()).rejects.toBe(offline)
  })

  it('a page reached through an offline-copy cursor stays in the copy (the server cannot read it)', async () => {
    const fetcher = vi.fn(async () => respond(200, serverPage))
    __setDiagramListFetchForTest(fetcher)
    const page = await fetchDiagramListPageOrOfflineCopy({ after: `${OFFLINE_COPY_CURSOR_PREFIX}abc` })
    expect(page.source).toBe('offline-copy')
    expect(fetcher).not.toHaveBeenCalled()
    expect(copy.queryDiagramList).toHaveBeenCalledWith(expect.objectContaining({ after: `${OFFLINE_COPY_CURSOR_PREFIX}abc` }), expect.anything())
    copy.queryDiagramList.mockResolvedValueOnce(copyPage({ listable: false }))
    await expect(fetchDiagramListPageOrOfflineCopy({ after: `${OFFLINE_COPY_CURSOR_PREFIX}abc` })).rejects.toThrow(/no longer/)
  })

  it('"load more" of a SERVER listing never falls to the copy (it has no page there)', async () => {
    const offline = new TypeError('Failed to fetch')
    __setDiagramListFetchForTest(async () => { throw offline })
    await expect(fetchDiagramListPageOrOfflineCopy({ after: 'server-signed-cursor' })).rejects.toBe(offline)
    expect(copy.queryDiagramList).not.toHaveBeenCalled()
  })

  it('passes the caller’s limit to the copy', async () => {
    __setDiagramListFetchForTest(async () => { throw new TypeError('Failed to fetch') })
    await fetchDiagramListPageOrOfflineCopy({ limit: 25 })
    expect(copy.queryDiagramList).toHaveBeenCalledWith(expect.objectContaining({ limit: 25 }), expect.anything())
  })

  it('a copy that never answers fails the page at the 10 s deadline, never hangs it', async () => {
    vi.useFakeTimers()
    try {
      const offline = new TypeError('Failed to fetch')
      __setDiagramListFetchForTest(async () => { throw offline })
      copy.queryDiagramList.mockImplementation((_input: unknown, signal?: AbortSignal) => new Promise((_, reject) => {
        signal?.addEventListener('abort', () => reject(signal.reason))
      }))
      const verdict = fetchDiagramListPageOrOfflineCopy().then(() => 'answered', (error: unknown) => error)
      await vi.advanceTimersByTimeAsync(9_000)
      await vi.advanceTimersByTimeAsync(1_001)
      expect(await verdict).toBe(offline)
    } finally {
      vi.useRealTimers()
    }
  })
})
