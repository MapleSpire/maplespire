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
 * Model Connections greys its edits until the bridge listens to the
 * store, or gives up. Until then a deleted connection was recorded nowhere and came back.
 */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ModelQuery } from '../../lib/modelQuery/types'

const mocks = vi.hoisted(() => ({ tombstoneConnectionOffWindow: vi.fn(), isBootFromServerActive: vi.fn(() => false) }))
vi.mock('react-i18next', async (importOriginal) => ({
  ...await importOriginal<typeof import('react-i18next')>(),
  useTranslation: () => ({ t: (key: string) => key }),
}))
vi.mock('../../lib/automerge/bridge', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../lib/automerge/bridge')>(),
  tombstoneConnectionOffWindow: mocks.tombstoneConnectionOffWindow,
  isBootFromServerActive: mocks.isBootFromServerActive,
}))
// jsdom reports every box at 0: the real virtual list would render no row.
vi.mock('../common/VirtualList', () => ({
  useVirtualRows: ({ count }: { count: number }) => ({
    virtualItems: Array.from({ length: count }, (_, index) => ({ index, key: index, start: 0, end: 0 })),
    totalSize: 0,
    measureElement: () => {},
  }),
}))

const { ConnectionsTable } = await import('./ConnectionsTable')
const { pagedModelQuery } = await import('../../lib/modelQuery/paged')
const { __setModelQueryForTest } = await import('../../lib/modelQuery')
const { useModelStore } = await import('../../stores/modelStore')
const { useAutomergeStatus } = await import('../../stores/automergeStatusStore')

const project = (projectedWorkspace: string | null) => act(() => { useAutomergeStatus.setState({ projectedWorkspace }) })
const disabled = (id: string) => (screen.getByTestId(id) as HTMLButtonElement).disabled

beforeEach(() => {
  mocks.tombstoneConnectionOffWindow.mockClear()
  useModelStore.setState({
    objects: [], connections: [], groups: [], diagrams: [], flows: [], selectedItems: [],
    pendingDeletedConnectionIds: [], workspaceReadOnly: false,
  })
  __setModelQueryForTest({
    ...pagedModelQuery,
    connectionPage: async () => ({
      items: [{
        connection: { id: 'c1', fromId: 'a', toId: 'b', type: 'solid', label: 'calls' },
        fromName: 'A', toName: 'B', fromType: 'app', toType: 'app', diagramCount: 0, flowCount: 0,
      }],
      nextCursor: null, total: 1, projectionGeneration: 0, coverage: 'full',
    }),
  } as unknown as ModelQuery)
})
afterEach(() => {
  cleanup()
  __setModelQueryForTest(null)
  useAutomergeStatus.getState().beginWorkspaceSwitch()
})

describe('Model Connections while the page opens', () => {
  it('greys the delete and says why, then offers it in the menu already open', async () => {
    project(null)
    render(<ConnectionsTable />)
    fireEvent.click(await screen.findByTestId('connection-row-menu-c1'))
    expect(disabled('connection-row-delete-c1')).toBe(true)
    expect(screen.getByTestId('opening-note').textContent).toBe('layoutNav.shell.openingHint')
    fireEvent.click(screen.getByTestId('connection-row-delete-c1'))
    expect(useModelStore.getState().pendingDeletedConnectionIds).toEqual([])
    expect(mocks.tombstoneConnectionOffWindow).not.toHaveBeenCalled()

    project('l1/current')
    expect(screen.queryByTestId('opening-note')).toBeNull()
    fireEvent.click(screen.getByTestId('connection-row-delete-c1'))
    expect(useModelStore.getState().pendingDeletedConnectionIds).toEqual(['c1'])
    expect(mocks.tombstoneConnectionOffWindow).toHaveBeenCalledTimes(1)
  })

  it('greys an open menu again when the workspace opens again', async () => {
    project('l1/current')
    render(<ConnectionsTable />)
    fireEvent.click(await screen.findByTestId('connection-row-menu-c1'))
    expect(screen.getByTestId('connection-row-delete-c1')).toBeTruthy()
    expect(disabled('connection-row-delete-c1')).toBe(false)
    act(() => { useAutomergeStatus.getState().beginWorkspaceSwitch() })
    expect(disabled('connection-row-delete-c1')).toBe(true)
  })

  it('still offers nothing to a view-only session once open', async () => {
    useModelStore.setState({ workspaceReadOnly: true })
    project('l1/current')
    render(<ConnectionsTable />)
    await screen.findByText('calls')
    expect(screen.queryByTestId('connection-row-menu-c1')).toBeNull()
  })

  it('a lost connection does not lock the page: only a boot that has not finished does', async () => {
    project('l1/current')
    act(() => { useAutomergeStatus.getState().setStatus('offline') })
    render(<ConnectionsTable />)
    fireEvent.click(await screen.findByTestId('connection-row-menu-c1'))
    expect(disabled('connection-row-delete-c1')).toBe(false)
  })

  // This one gesture is kept after a failed opening (measured), so it is offered
  // again.
  it('a FAILED opening lifts the lock when the bridge can record the delete, and the offline or saving status after it does not bring it back', async () => {
    mocks.isBootFromServerActive.mockReturnValue(true)
    act(() => { useAutomergeStatus.getState().beginWorkspaceSwitch() })
    render(<ConnectionsTable />)
    fireEvent.click(await screen.findByTestId('connection-row-menu-c1'))
    expect(disabled('connection-row-delete-c1')).toBe(true)
    act(() => { useAutomergeStatus.setState({ openingStalled: true }) })
    expect(disabled('connection-row-delete-c1')).toBe(true)
    for (const status of ['error', 'offline', 'saving'] as const) {
      act(() => { useAutomergeStatus.getState().setStatus(status) })
      expect(disabled('connection-row-delete-c1')).toBe(false)
    }
  })

  // The real tombstone returns at once then: no journal, no message, row back.
  it('an opening that failed before the root was resolved keeps the delete greyed', async () => {
    mocks.isBootFromServerActive.mockReturnValue(false)
    act(() => { useAutomergeStatus.getState().beginWorkspaceSwitch() })
    act(() => { useAutomergeStatus.getState().setStatus('error') })
    render(<ConnectionsTable />)
    fireEvent.click(await screen.findByTestId('connection-row-menu-c1'))
    expect(disabled('connection-row-delete-c1')).toBe(true)
  })
})
