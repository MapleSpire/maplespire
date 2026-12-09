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
 * Offline under the SUMMARY contract, the diagram list must not render an empty
 * grid plus "Unable to load diagrams" while the bridge holds a perfectly good
 * local window (`summaryRegistryMetas`, projected into the store). Being offline
 * is exactly when a user needs to see the diagrams they DO have.
 */

// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, cleanup, waitFor, fireEvent } from '@testing-library/react'
import { useModelStore } from '../../stores/modelStore'
import type { Diagram } from '../../types'

const mocks = vi.hoisted(() => ({
  fetchDiagramListPage: vi.fn(),
  isRegistrySummaryOnlyActive: vi.fn(),
  isServerReadModelEnabled: vi.fn(),
}))

vi.mock('react-i18next', async (importOriginal) => ({
  ...await importOriginal<typeof import('react-i18next')>(),
  useTranslation: () => ({ t: (key: string) => key }),
}))
vi.mock('../../lib/modelQuery/diagrams', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../lib/modelQuery/diagrams')>(),
  fetchDiagramListPage: mocks.fetchDiagramListPage,
}))
// The bridge is a very large module with a live repo; the list only asks it one
// question, so answer that question directly.
vi.mock('../../lib/automerge/bridge', () => ({
  isRegistrySummaryOnlyActive: mocks.isRegistrySummaryOnlyActive,
}))
vi.mock('../../lib/modelQuery/tierFlag', () => ({
  isServerReadModelEnabled: mocks.isServerReadModelEnabled,
}))

import { DiagramsListView } from './DiagramsListView'
import { __setDiagramListCopyForTest } from '../../lib/modelQuery/diagramListOffline'
import type { ModelCacheDiagramListPage } from '../../lib/modelQuery/modelReadCacheProtocol'

const copy = { queryDiagramList: vi.fn<(...args: unknown[]) => Promise<ModelCacheDiagramListPage>>() }

function completeCopy(): ModelCacheDiagramListPage {
  return {
    listable: true, coverage: 'full', generation: 42, completedAt: Date.UTC(2026, 10, 30, 9, 15),
    total: 10_000, nextCursor: 'offline-copy:next', probePresent: [],
    items: [{
      id: 'dg-copy', name: 'Copied diagram', type: 'context', objectCount: 3, connectionCount: 1, groupCount: 0,
      previewObjectIds: [], previewObjectTypes: [],
    }],
  }
}

function windowDiagram(id: string, name: string): Diagram {
  return { id, name, type: 'context', objectIds: [], connectionIds: [], groupIds: [] }
}

describe('the summary diagram list, offline', () => {
  beforeEach(() => {
    mocks.isRegistrySummaryOnlyActive.mockReturnValue(true)
    mocks.isServerReadModelEnabled.mockReturnValue(true)
    mocks.fetchDiagramListPage.mockRejectedValue(new Error('offline'))
    // What the bridge projects under the summary contract: the bounded window,
    // not the whole registry.
    useModelStore.setState({
      diagrams: [windowDiagram('d-local', 'Local window diagram')],
      domains: [], objects: [], connections: [], groups: [], flows: [], comments: [],
      currentDiagramId: null, workspaceReadOnly: false,
    })
  })

  afterEach(() => {
    cleanup()
    vi.clearAllMocks()
    __setDiagramListCopyForTest(null)
  })

  it('the complete offline copy: the server does not respond and the COMPLETE copy answers — "complete at G, dated", never "partial"', async () => {
    // Mutant: drop the copy rung (`fetchDiagramListPageOrOfflineCopy` →
    // the server alone) → the partial banner renders and the copy never.
    mocks.fetchDiagramListPage.mockRejectedValue(new TypeError('Failed to fetch'))
    copy.queryDiagramList.mockResolvedValue(completeCopy())
    __setDiagramListCopyForTest(copy)

    render(<DiagramsListView />)

    const banner = await screen.findByTestId('diagram-list-complete-offline')
    expect(banner.getAttribute('data-copy-generation')).toBe('42')
    expect(banner.getAttribute('data-copy-completed-at')).toBe(String(Date.UTC(2026, 10, 30, 9, 15)))
    expect(banner.textContent).toContain('diagramChrome.addShape.completeOffline')
    expect(screen.queryByTestId('diagram-list-partial-offline')).toBeNull()
    const scroll = screen.getByTestId('diagram-list-scroll')
    expect(scroll.getAttribute('data-list-source')).toBe('offline-copy')
    // The copy's page AND the session's own window (a diagram the copy lacks).
    expect(scroll.getAttribute('data-loaded-count')).toBe('2')
    // The window's ids were offered to the copy to learn which it holds.
    expect(copy.queryDiagramList).toHaveBeenCalledWith(expect.objectContaining({ probeIds: ['d-local'] }), expect.anything())
    expect(screen.queryByText('dataViewsB.diagrams.loadFailed')).toBeNull()
  })

  it('the complete offline copy: the footer is the copy’s total PLUS the cards the copy does not hold — never a window card it holds', async () => {
    mocks.fetchDiagramListPage.mockRejectedValue(new TypeError('Failed to fetch'))
    // d-local is window-only (a creation since the copy): 10 000 + 1.
    copy.queryDiagramList.mockResolvedValue(completeCopy())
    __setDiagramListCopyForTest(copy)
    const first = render(<DiagramsListView />)
    await waitFor(() => expect(screen.getByTestId('diagram-list-total').textContent).toBe('10001'))
    first.unmount()
    // The copy holds d-local (on a page not loaded yet): 10 000, not 10 001.
    copy.queryDiagramList.mockResolvedValue({ ...completeCopy(), probePresent: ['d-local'] })
    render(<DiagramsListView />)
    await screen.findByTestId('diagram-list-complete-offline')
    await waitFor(() => expect(screen.getByTestId('diagram-list-total').textContent).toBe('10000'))
  })

  it('the complete offline copy: the search narrows the window cards layered on the copy too', async () => {
    mocks.fetchDiagramListPage.mockRejectedValue(new TypeError('Failed to fetch'))
    copy.queryDiagramList.mockResolvedValue(completeCopy())
    __setDiagramListCopyForTest(copy)
    render(<DiagramsListView />)
    await screen.findByTestId('diagram-list-complete-offline')
    fireEvent.change(screen.getByTestId('diagrams-search'), { target: { value: 'Copied' } })
    await waitFor(() => expect(copy.queryDiagramList).toHaveBeenCalledWith(expect.objectContaining({ query: 'Copied' }), expect.anything()))
    // The copy's card matches; the window's "Local window diagram" does not.
    await waitFor(() => expect(screen.getByTestId('diagram-list-scroll').getAttribute('data-loaded-count')).toBe('1'))
  })

  it('the complete offline copy: on the copy, the page asks the SERVER again every 15 s and goes back to it once it answers', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      mocks.fetchDiagramListPage.mockRejectedValue(new TypeError('Failed to fetch'))
      copy.queryDiagramList.mockResolvedValue(completeCopy())
      __setDiagramListCopyForTest(copy)
      render(<DiagramsListView />)
      await screen.findByTestId('diagram-list-complete-offline')
      mocks.fetchDiagramListPage.mockClear()
      mocks.fetchDiagramListPage.mockResolvedValue({
        total: 1, limit: 60, nextCursor: null, nextOffset: null,
        items: [{ id: 'dg-server', name: 'Server', type: 'context', objectCount: 0, connectionCount: 0, groupCount: 0, previewObjectIds: [], previewObjectTypes: [] }],
      })
      await vi.advanceTimersByTimeAsync(14_000)
      expect(mocks.fetchDiagramListPage).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1_100)
      expect(mocks.fetchDiagramListPage).toHaveBeenCalledWith({ offset: 0, limit: 1 }, expect.anything())
      await vi.advanceTimersByTimeAsync(500)
      await waitFor(() => expect(screen.getByTestId('diagram-list-scroll').getAttribute('data-list-source')).toBe('server'))
      expect(screen.queryByTestId('diagram-list-complete-offline')).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('the complete offline copy: never both banners — a failed refetch over the copy shows "partial" only', async () => {
    mocks.fetchDiagramListPage.mockRejectedValue(new TypeError('Failed to fetch'))
    copy.queryDiagramList.mockResolvedValue(completeCopy())
    __setDiagramListCopyForTest(copy)
    render(<DiagramsListView />)
    await screen.findByTestId('diagram-list-complete-offline')
    copy.queryDiagramList.mockRejectedValue(new Error('worker gone'))
    fireEvent.change(screen.getByTestId('diagrams-search'), { target: { value: 'x' } })
    await waitFor(() => expect(screen.getByTestId('diagram-list-partial-offline')).toBeTruthy())
    expect(screen.queryByTestId('diagram-list-complete-offline')).toBeNull()
  })

  it('the complete offline copy: without a complete copy the banner stays "partial"', async () => {
    mocks.fetchDiagramListPage.mockRejectedValue(new TypeError('Failed to fetch'))
    copy.queryDiagramList.mockResolvedValue({ ...completeCopy(), listable: false, items: [], total: 0 })
    __setDiagramListCopyForTest(copy)

    render(<DiagramsListView />)

    await waitFor(() => expect(screen.getByTestId('diagram-list-partial-offline')).toBeTruthy())
    expect(screen.queryByTestId('diagram-list-complete-offline')).toBeNull()
    expect(screen.getByTestId('diagram-list-scroll').getAttribute('data-list-source')).toBe('partial-window')
  })

  it('falls back to the local window with an honest partial message, not the failure screen', async () => {
    // Mutant: drop the `localWindowFallback` fallback → the grid is empty and
    // `loadFailed` renders instead, which is the pre-fold behaviour.
    render(<DiagramsListView />)

    await waitFor(() => expect(screen.getByTestId('diagram-list-partial-offline')).toBeTruthy())
    // The grid itself is virtualised and jsdom measures every box at 0, so the
    // CARDS are not a usable witness here. The placeholder is: the view renders
    // exactly one of loading / loadFailed / empty when `filtered.length === 0`,
    // so all three being absent proves the local window populated the list.
    expect(screen.queryByText('dataViewsB.diagrams.loadFailed')).toBeNull()
    expect(screen.queryByText('dataViewsB.diagrams.empty')).toBeNull()
    expect(screen.queryByText('dataViewsB.diagrams.loading')).toBeNull()
  })

  it('a CLASSIC server-paged list keeps the failure screen — the window is only summary-shaped', async () => {
    // The other server-paged mode (a View-grant session on a classic workspace)
    // has a COMPLETE resident registry, so a server failure there is a real
    // failure and the honest answer is still "unable to load". This is also the
    // guard against the fallback quietly widening into a mode where it would
    // mean something different.
    mocks.isRegistrySummaryOnlyActive.mockReturnValue(false)
    useModelStore.setState({ workspaceReadOnly: true })

    render(<DiagramsListView />)

    await waitFor(() => expect(screen.getByText('dataViewsB.diagrams.loadFailed')).toBeTruthy())
    expect(screen.queryByTestId('diagram-list-partial-offline')).toBeNull()
  })
})
