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

import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import { useLayoutEffect } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as switches from '../../lib/automerge/switchWorkspace'
import { currentWorkspaceRef, setActiveWorkspaceRef } from '../../lib/automerge/workspace'
import { __setModelQueryForTest, residentModelQuery } from '../../lib/modelQuery'
import type { ObjectExplorerRow } from '../../lib/modelQuery/types'
import { useAuthStore } from '../../stores/authStore'
import { useAutomergeStatus } from '../../stores/automergeStatusStore'
import { useWorkspaceStore } from '../../stores/workspaceStore'
import { reconciledChildDisclosure, useObjectExplorer } from './useObjectExplorer'

const staleParent = { childCount: 1, hasChildren: true }

describe('object explorer disclosure reconciliation', () => {
  it('removes a stale chevron when an authoritative child page is empty', () => {
    expect(reconciledChildDisclosure(staleParent, {
      items: [], nextCursor: null, loading: false, loaded: true, error: null, coverage: 'full',
    })).toEqual({ childCount: 0, hasChildren: false })
  })

  it('also treats a server page without an explicit coverage field as authoritative', () => {
    expect(reconciledChildDisclosure(staleParent, {
      items: [], nextCursor: null, loading: false, loaded: true, error: null,
    })).toEqual({ childCount: 0, hasChildren: false })
  })

  it('removes a dead chevron from an empty offline working set', () => {
    expect(reconciledChildDisclosure(staleParent, {
      items: [], nextCursor: null, loading: false, loaded: true, error: null, coverage: 'working-set',
    })).toEqual({ childCount: 0, hasChildren: false })
  })

  it('keeps the chevron while children exist or the request can continue', () => {
    expect(reconciledChildDisclosure(staleParent, {
      items: [{ id: 'child' } as never], nextCursor: null,
      loading: false, loaded: true, error: null, coverage: 'full',
    })).toEqual(staleParent)
  })
})

describe('explorer workspace at startup', () => {
  const original = currentWorkspaceRef()
  const user = { id: 'member', email: 'member@example.org', isPlatformAdmin: false }
  const filters = { types: ['app'] as Array<'app'> }
  const page = { projectionGeneration: 1, items: [], nextCursor: null, total: 0 }
  const row: ObjectExplorerRow = {
    id: 'old', name: 'Old', kind: 'object', type: 'app', parentId: null, ...staleParent,
    canAcceptChildren: true, appCount: 0, storeCount: 0, componentCount: 0, connectionCount: 0,
    diagramCount: 0, inDiagram: false, breadcrumb: [],
  }

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    __setModelQueryForTest(null)
    setActiveWorkspaceRef(original)
    useAuthStore.setState(useAuthStore.getInitialState())
    useAutomergeStatus.setState(useAutomergeStatus.getInitialState())
    useWorkspaceStore.setState(useWorkspaceStore.getInitialState())
  })

  it.each(['on', 'dual'] as const)('waits for the %s workspace even for filters and retries', async (stage) => {
    const tree = vi.fn(async () => page)
    const search = vi.fn(async () => page)
    __setModelQueryForTest({ ...residentModelQuery, objectTreePage: tree, objectSearchPage: search })
    const { result, rerender } = renderHook(
      (refreshKey) => useObjectExplorer({ query: '', filters, diagramId: null, refreshKey }),
      { initialProps: 0 },
    )
    expect(tree).not.toHaveBeenCalled()
    expect(search).not.toHaveBeenCalled()
    act(() => useAuthStore.setState({ config: { stage, devLogin: true }, loading: false, user: stage === 'on' ? user : null }))
    rerender(1)
    act(() => result.current.retry())
    expect(tree).not.toHaveBeenCalled()
    expect(search).not.toHaveBeenCalled()
    act(() => {
      setActiveWorkspaceRef({ landscapeId: 'allowed', versionId: 'current' })
      useWorkspaceStore.setState({ ref: currentWorkspaceRef(), bootResolved: true })
    })
    await waitFor(() => expect(result.current.searchPage.loaded).toBe(true))
    expect(tree).toHaveBeenCalledTimes(1)
    expect(search).toHaveBeenCalledTimes(1)
  })

  it('does not request an authenticated workspace while signed out or reloading the session', async () => {
    const tree = vi.fn(async () => page)
    __setModelQueryForTest({ ...residentModelQuery, objectTreePage: tree })
    useWorkspaceStore.setState({ bootResolved: true })
    useAuthStore.setState({ config: { stage: 'on', devLogin: true }, loading: false, user: null })
    renderHook(() => useObjectExplorer({ query: '', filters: {}, diagramId: null, refreshKey: 0 }))
    expect(tree).not.toHaveBeenCalled()
    act(() => useAuthStore.setState({ user, loading: true }))
    expect(tree).not.toHaveBeenCalled()
    act(() => useAuthStore.setState({ loading: false }))
    await waitFor(() => expect(tree).toHaveBeenCalledTimes(1))
  })

  it('opens without auth and cancels both old reads when the version changes with the same diagram id', async () => {
    const signals: AbortSignal[] = []
    const read = async (_request: unknown, signal?: AbortSignal) => {
      if (signal) signals.push(signal)
      if (signals.length <= 2) return new Promise<typeof page>(() => {})
      return page
    }
    __setModelQueryForTest({ ...residentModelQuery, objectTreePage: read, objectSearchPage: read })
    useAuthStore.setState({ config: { stage: 'off', devLogin: false }, loading: false })
    const { result } = renderHook(() => useObjectExplorer({ query: '', filters, diagramId: 'same', refreshKey: 0 }))
    expect(signals).toHaveLength(2)
    act(() => setActiveWorkspaceRef({ ...original, versionId: 'next' }))
    expect(signals.slice(0, 2).every(signal => signal.aborted)).toBe(true)
    await waitFor(() => expect(result.current.treeRoot?.loaded && result.current.searchPage.loaded).toBe(true))
    expect(signals).toHaveLength(4)
  })

  it('never paints old rows or opens stale branches on the first commit in another workspace', async () => {
    const old = { ...page, items: [row], total: 1 }
    const requests: Array<string | null | undefined> = []
    const commits: string[] = []
    __setModelQueryForTest({
      ...residentModelQuery,
      objectTreePage: async ({ parentId }) => {
        if (currentWorkspaceRef().versionId !== 'next') return old
        requests.push(parentId)
        return page
      },
      objectSearchPage: async () => currentWorkspaceRef().versionId === 'next' ? page : old,
    })
    useAuthStore.setState({ config: { stage: 'off', devLogin: false }, loading: false })
    const { result } = renderHook(() => {
      const explorer = useObjectExplorer({ query: '', filters, diagramId: null, refreshKey: 0,
        controlledExpandedIds: currentWorkspaceRef().versionId === 'next' ? ['old'] : [] })
      useLayoutEffect(() => {
        if (currentWorkspaceRef().versionId === 'next') {
          commits.push(...[...explorer.rows, ...explorer.treeRoot?.items ?? []].map(item => item.id))
        }
      })
      return explorer
    })
    await waitFor(() => expect(result.current.rows[0]?.id).toBe('old'))
    act(() => setActiveWorkspaceRef({ ...original, versionId: 'next' }))
    await waitFor(() => expect(result.current.treeRoot?.loaded && result.current.searchPage.loaded).toBe(true))
    expect(commits).toEqual([])
    expect(requests).toEqual([null])
  })

  it('invalidates a reloaded current pointer before the next projection, even when the ref stays equal', async () => {
    const loads = vi.spyOn(switches, 'workspaceLoadsStarted').mockReturnValue(0)
    const tree = vi.fn(async () => ({ ...page, items: [row], total: 1 }))
    __setModelQueryForTest({ ...residentModelQuery, objectTreePage: tree })
    useAuthStore.setState({ config: { stage: 'off', devLogin: false }, loading: false })
    const { result } = renderHook(() => useObjectExplorer({ query: '', filters: {}, diagramId: null, refreshKey: 0 }))
    await waitFor(() => expect(result.current.rows).toHaveLength(1))
    loads.mockReturnValue(1)
    act(() => useAutomergeStatus.getState().beginWorkspaceSwitch())
    expect(result.current.rows).toHaveLength(0)
    expect(tree).toHaveBeenCalledTimes(1)
    act(() => useAutomergeStatus.getState().markWorkspaceProjected('default/current'))
    await waitFor(() => expect(result.current.rows).toHaveLength(1))
    expect(tree).toHaveBeenCalledTimes(2)
  })

  it.each(['tree', 'search'])('discards a late %s refresh before following its old cursor', async (mode) => {
    let release!: () => void
    const wait = new Promise<void>(resolve => { release = resolve })
    const read = vi.fn(async (request: { cursor?: string | null }) => {
      if (currentWorkspaceRef().versionId === 'next' || request.cursor) return page
      if (read.mock.calls.length === 2) {
        await wait // deliberately ignore the abort
        return { ...page, items: [row], nextCursor: 'old-cursor', total: 2 }
      }
      return { ...page, items: [row, { ...row, id: 'second' }], total: 2 }
    })
    __setModelQueryForTest({ ...residentModelQuery,
      objectTreePage: mode === 'tree' ? read : async () => page,
      objectSearchPage: read,
    })
    useAuthStore.setState({ config: { stage: 'off', devLogin: false }, loading: false })
    const { result, rerender } = renderHook(
      refreshKey => useObjectExplorer({ query: '', filters: mode === 'tree' ? {} : filters, diagramId: null, refreshKey }),
      { initialProps: 0 },
    )
    await waitFor(() => expect(result.current.rows).toHaveLength(2))
    rerender(1)
    await waitFor(() => expect(read).toHaveBeenCalledTimes(2))
    act(() => setActiveWorkspaceRef({ ...original, versionId: 'next' }))
    await act(async () => { release(); await wait })
    expect(read.mock.calls.map(([request]) => request.cursor)).toEqual([null, null, null])
    expect(result.current.rows).toHaveLength(0)
  })
})

describe('useObjectExplorer concurrent refresh', () => {
  beforeEach(() => useAuthStore.setState({ config: { stage: 'off', devLogin: false }, loading: false }))
  afterEach(() => __setModelQueryForTest(null))

  it('a new revision never starts a refresh inside the commit\'s passive effects — one macrotask later, ONE refresh for a burst of revisions', async () => {
    let calls = 0
    __setModelQueryForTest({
      ...residentModelQuery,
      objectTreePage: async () => { calls += 1; return { projectionGeneration: 1, items: [], nextCursor: null, total: 0 } },
    })
    const { result, rerender } = renderHook(
      ({ refreshKey }) => useObjectExplorer({ query: '', filters: {}, diagramId: null, refreshKey }),
      { initialProps: { refreshKey: 0 } },
    )
    await waitFor(() => expect(result.current.rows).toBeDefined())
    await waitFor(() => expect(calls).toBe(1))
    // A burst of store revisions, one commit each (thousands of objects created offline).
    for (let revision = 1; revision <= 3; revision += 1) rerender({ refreshKey: revision })
    expect(calls).toBe(1)
    await waitFor(() => expect(calls).toBe(2))
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(calls).toBe(2)
  })

  it('a refresh armed just before the explorer unmounts never runs', async () => {
    let calls = 0
    __setModelQueryForTest({
      ...residentModelQuery,
      objectTreePage: async () => { calls += 1; return { projectionGeneration: 1, items: [], nextCursor: null, total: 0 } },
    })
    const { result, rerender, unmount } = renderHook(
      ({ refreshKey }) => useObjectExplorer({ query: '', filters: {}, diagramId: null, refreshKey }),
      { initialProps: { refreshKey: 0 } },
    )
    await waitFor(() => expect(result.current.rows).toBeDefined())
    await waitFor(() => expect(calls).toBe(1))
    rerender({ refreshKey: 1 })
    unmount()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(calls).toBe(1)
  })

  it('keeps a deep search window visible and revalidates all loaded pages', async () => {
    let revision = 1
    let releaseRevisionTwo!: () => void
    const revisionTwoGate = new Promise<void>((resolve) => { releaseRevisionTwo = resolve })
    let revisionTwoStarted = false
    const records: ObjectExplorerRow[] = Array.from({ length: 100 }, (_, index) => ({
      id: `object-${index + 1}`,
      name: `Service ${index + 1}`,
      kind: 'object',
      type: 'app',
      parentId: null,
      childCount: 0,
      hasChildren: false,
      canAcceptChildren: true,
      appCount: 0,
      storeCount: 0,
      componentCount: 0,
      connectionCount: 0,
      diagramCount: 0,
      inDiagram: false,
      breadcrumb: [],
    }))
    __setModelQueryForTest({
      ...residentModelQuery,
      objectTreePage: async () => ({
        projectionGeneration: revision, items: [], nextCursor: null, total: 100,
      }),
      objectSearchPage: async (options) => {
        const requestRevision = revision
        const offset = options.cursor ? Number(options.cursor.slice('offset:'.length)) : 0
        if (requestRevision === 2 && offset === 0) {
          revisionTwoStarted = true
          await revisionTwoGate
        }
        const items = records.slice(offset, offset + 50).map((row) => ({
          ...row,
          name: requestRevision > 1 && row.id === 'object-1'
            ? `Service 1 revised ${requestRevision}`
            : row.name,
        }))
        return {
          projectionGeneration: requestRevision,
          items,
          nextCursor: offset + items.length < records.length ? `offset:${offset + items.length}` : null,
          total: records.length,
        }
      },
    })

    const { result, rerender } = renderHook(
      ({ refreshKey }) => useObjectExplorer({
        query: 'service', filters: {}, diagramId: null, refreshKey,
      }),
      { initialProps: { refreshKey: revision } },
    )
    await waitFor(() => expect(result.current.rows).toHaveLength(50), { timeout: 2_000 })
    act(() => result.current.loadMoreSearch())
    await waitFor(() => expect(result.current.rows).toHaveLength(100))

    revision = 2
    rerender({ refreshKey: revision })
    expect(result.current.rows).toHaveLength(100)
    await waitFor(() => expect(revisionTwoStarted).toBe(true))
    revision = 3
    rerender({ refreshKey: revision })
    releaseRevisionTwo()
    await waitFor(() => expect(result.current.rows[0]?.name).toBe('Service 1 revised 3'))
    expect(result.current.rows).toHaveLength(100)
    expect(new Set(result.current.rows.map((row) => row.id)).size).toBe(100)
  })
})
