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
 * The diagram list greys its edits until the bridge listens to the
 * store, or gives up. Until then a diagram created, renamed or deleted was recorded nowhere.
 * Both ways the list is read: the
 * store (ordinary workspace) and the server's pages (summary).
 */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Diagram } from '../../types'

const mocks = vi.hoisted(() => ({ fetchDiagramListPage: vi.fn(), summary: vi.fn(() => false) }))
vi.mock('../../lib/modelQuery/diagrams', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../lib/modelQuery/diagrams')>(),
  fetchDiagramListPage: mocks.fetchDiagramListPage,
}))
vi.mock('react-i18next', async (importOriginal) => ({
  ...await importOriginal<typeof import('react-i18next')>(),
  useTranslation: () => ({ t: (key: string) => key }),
}))
vi.mock('../layout/WorkspaceShell', () => ({
  WorkspaceShell: ({ children, pill }: { children: React.ReactNode; pill?: React.ReactNode }) => <div>{pill}{children}</div>,
  WorkspacePill: ({ add }: { add?: { testId: string; onClick: () => void; locked?: boolean } }) =>
    add ? <button data-testid={add.testId} onClick={add.onClick} disabled={add.locked} /> : null,
  PillFilterPopover: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  ShellRightPanel: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  ShellFieldRow: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))
vi.mock('../modals/ImportModal', () => ({ ImportModal: () => null }))
// jsdom reports every box at 0: the real grid would render no card.
vi.mock('../common/VirtualGrid', () => ({
  VirtualGrid: <T,>({ items, renderItem }: { items: T[]; renderItem: (item: T) => React.ReactNode }) => (
    <div>{items.map((item) => renderItem(item))}</div>
  ),
}))
vi.mock('../../lib/automerge/bridge', () => ({
  isRegistrySummaryOnlyActive: mocks.summary,
  sessionLocalDiagramIds: () => new Set<string>(),
}))
vi.mock('../../lib/modelQuery/tierFlag', () => ({ isServerReadModelEnabled: () => true }))

const { DiagramsListView } = await import('./DiagramsListView')
const { diagramListItemFromDiagram } = await import('../../lib/modelQuery/diagrams')
const { useModelStore } = await import('../../stores/modelStore')
const { useAutomergeStatus } = await import('../../stores/automergeStatusStore')

const one: Diagram = { id: 'd1', name: 'One', type: 'context', objectIds: [], connectionIds: [], groupIds: [], layouts: {} }
const project = (projectedWorkspace: string | null) => act(() => { useAutomergeStatus.setState({ projectedWorkspace }) })
const disabled = (id: string) => (screen.getByTestId(id) as HTMLButtonElement).disabled
const names = () => useModelStore.getState().diagrams.map((d) => d.name)

beforeEach(() => {
  mocks.fetchDiagramListPage.mockReset().mockResolvedValue({
    total: 1, limit: 60, nextCursor: null, nextOffset: null, items: [diagramListItemFromDiagram(one)],
  })
  useModelStore.setState({
    diagrams: [one], objects: [], connections: [], groups: [], domains: [], flows: [], selectedItems: [],
    currentDiagramId: 'd1', workspaceReadOnly: false, pendingDeletedDiagramIds: [], deletedDiagramIds: [],
  })
})
afterEach(() => { cleanup(); useAutomergeStatus.getState().beginWorkspaceSwitch() })

describe.each([['ordinary', false], ['summary', true]])('the diagram list while the page opens, %s workspace', (_name, summary) => {
  beforeEach(() => { mocks.summary.mockReturnValue(summary) })

  it('greys New and the edits of the card menu, not Open; then offers them', async () => {
    project(null)
    render(<DiagramsListView />)
    await screen.findByTestId('diagram-card-d1')
    expect(disabled('create-diagram-button')).toBe(true)
    fireEvent.click(screen.getByTestId('diagram-menu-d1'))
    const items = ['diagram-rename-d1', 'diagram-duplicate', 'diagram-delete']
    expect(items.map(disabled)).toEqual([true, true, true])
    expect(screen.getByText('dataViewsB.diagrams.card.menu.openDiagram').closest('button')!.disabled).toBe(false)
    expect(screen.getByTestId('opening-note').textContent).toBe('layoutNav.shell.openingHint')
    fireEvent.click(screen.getByTestId('diagram-delete'))
    expect(useModelStore.getState().pendingDeletedDiagramIds).toEqual([])

    project('l1/current')
    expect(disabled('create-diagram-button')).toBe(false)
    expect(items.map(disabled)).toEqual([false, false, false])
    fireEvent.click(screen.getByTestId('diagram-delete'))
    expect(useModelStore.getState().pendingDeletedDiagramIds).toEqual(['d1'])
  })

  it('reads the list from the same place, locked or not', async () => {
    project(null)
    render(<DiagramsListView />)
    await screen.findByTestId('diagram-card-d1')
    project('l1/current')
    await act(async () => { await new Promise((r) => setTimeout(r, 200)) })
    expect(mocks.fetchDiagramListPage).toHaveBeenCalledTimes(summary ? 1 : 0)
  })

  it('locks the open menus when the workspace opens again', async () => {
    project('l1/current')
    render(<DiagramsListView />)
    await screen.findByTestId('diagram-card-d1')
    fireEvent.click(screen.getByTestId('create-diagram-button'))
    fireEvent.click(screen.getByTestId('diagram-menu-d1'))
    expect(screen.getByTestId('create-blank')).toBeTruthy()
    expect(screen.getByTestId('diagram-delete')).toBeTruthy()
    project(null)
    expect(screen.queryByTestId('create-blank')).toBeNull()
    expect(disabled('diagram-delete')).toBe(true)
  })

  it('a rename open when the bridge stops writes nothing and keeps its text', async () => {
    project('l1/current')
    render(<DiagramsListView />)
    await screen.findByTestId('diagram-card-d1')
    fireEvent.click(screen.getByTestId('diagram-menu-d1'))
    fireEvent.click(screen.getByTestId('diagram-rename-d1'))
    const input = screen.getByDisplayValue('One')
    fireEvent.change(input, { target: { value: 'Two' } })
    project(null)
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(names()).toEqual(['One'])
    expect(screen.getByDisplayValue('Two')).toBeTruthy()

    project('l1/current')
    fireEvent.keyDown(screen.getByDisplayValue('Two'), { key: 'Enter' })
    expect(names()).toEqual(['Two'])
  })

  it('a lost connection does not lock the list', async () => {
    project('l1/current')
    act(() => { useAutomergeStatus.getState().setStatus('offline') })
    render(<DiagramsListView />)
    fireEvent.click(await screen.findByTestId('diagram-menu-d1'))
    expect(disabled('diagram-delete')).toBe(false)
    expect(disabled('create-diagram-button')).toBe(false)
  })

  // Create, rename and delete made after a failed opening were lost 6 times out
  // of 6.
  it('a FAILED opening keeps the lock, says so, and a late opening lifts it', async () => {
    act(() => { useAutomergeStatus.getState().beginWorkspaceSwitch() })
    render(<DiagramsListView />)
    fireEvent.click(await screen.findByTestId('diagram-menu-d1'))
    const edits = ['create-diagram-button', 'diagram-rename-d1', 'diagram-duplicate', 'diagram-delete']
    for (const status of ['error', 'offline', 'saving'] as const) {
      act(() => { useAutomergeStatus.getState().setStatus(status) })
      expect(edits.map(disabled)).toEqual([true, true, true, true])
      expect(screen.getByTestId('opening-note').textContent).toBe('layoutNav.shell.notOpenHint')
    }
    project('l1/current')
    expect(edits.map(disabled)).toEqual([false, false, false, false])
    expect(screen.queryByTestId('opening-note')).toBeNull()
  })
})
