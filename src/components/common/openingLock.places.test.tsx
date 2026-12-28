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
//
// The places, besides Diagrams, Model Connections and Model Objects,
// where a gesture made before the opening ends reached no document. Each is
// greyed while the page opens, says why, writes nothing, and works again as
// soon as the opening ends. Real stores; the list is this file's `PLACES`.
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import type { ReactElement } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useAuthStore } from '../../stores/authStore'
import { useAutoLayoutStore } from '../../stores/autoLayoutStore'
import { useAutomergeStatus } from '../../stores/automergeStatusStore'
import { useModelStore } from '../../stores/modelStore'
import { useUIStore } from '../../stores/uiStore'
import type { C4Object, Comment, DecisionRecord, Diagram, Flow } from '../../types'

const HINT = 'layoutNav.shell.openingHint'

vi.mock('react-i18next', async (importOriginal) => ({
  ...await importOriginal<typeof import('react-i18next')>(),
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en', resolvedLanguage: 'en' } }),
}))
vi.mock('./VirtualList', () => ({
  useVirtualRows: ({ count }: { count: number }) => ({
    virtualItems: Array.from({ length: count }, (_, index) => ({ index, key: index, start: 0, end: 0 })),
    totalSize: 0,
    measureElement: () => undefined,
  }),
}))
vi.mock('../decision-records/ADRRichEditor', () => ({ ADRRichEditor: () => <div data-testid="rich-editor" /> }))
vi.mock('../../lib/automerge/history', () => ({
  listHistory: () => [{ hash: 'h1', time: 1, actor: 'a', message: 'older', heads: ['h1'] }, { hash: 'h0', time: 0, actor: 'a', message: 'oldest', heads: ['h0'] }],
  listCheckpoints: () => [{ id: 'cp', label: 'CP', heads: ['h'], createdAt: new Date().toISOString() }],
  addCheckpoint: vi.fn(),
  removeCheckpoint: vi.fn(),
  previewAt: () => undefined,
  restoreTo: () => ({ name: 'RESTORED', type: 'context' }),
}))
vi.mock('../../lib/automerge/bridge', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../lib/automerge/bridge')>(),
  getActiveDiagramHandle: () => ({ on: () => {}, off: () => {} }),
  isBootFromServerActive: () => false,
}))

const { WorkspacePill } = await import('../layout/WorkspaceShell')
const { OrgSwitcherMenu } = await import('../layout/OrgSwitcherMenu')
const { ExpandMenu } = await import('../diagram/ExpandMenu')
const { ADRDetail } = await import('../decision-records/ADRDetail')
const { CanvasToolbar } = await import('../comments/CanvasToolbar')
const { DecisionRecordsView } = await import('../decision-records/DecisionRecordsView')
const { CommentsPanel } = await import('../comments/CommentsPanel')
const { FlowPanel } = await import('../flow/FlowPanel')
const { DiagramHistoryPanel } = await import('../history/DiagramHistoryPanel')

const sys: C4Object = {
  id: 'sys', type: 'system', name: 'Shop', position: { x: 0, y: 0 }, size: { width: 10, height: 10 },
  tagAssignments: {}, tagOrder: [], scope: 'internal', status: 'live', properties: {},
}
const diagram: Diagram = { id: 'd1', name: 'Checkout', type: 'context', objectIds: ['sys'], connectionIds: [], groupIds: [] }
const adr: DecisionRecord = {
  id: 'adr', number: 1, title: 'Use S3', summary: '', status: 'in-progress', author: 'A', ownerId: 'me',
  createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', content: '', related: [],
}
const comment: Comment = {
  id: 'c1', diagramId: 'd1', type: 'question', text: 'why', position: { x: 0, y: 0 }, author: 'You',
  createdAt: '2026-01-01T00:00:00.000Z', resolved: false, pinned: false, replies: [],
}
const flow = {
  id: 'f1', name: 'Pay', diagramId: 'd1',
  steps: [
    { id: 's1', order: 0, orderKey: 'a0', type: 'information', title: 'First' },
    { id: 's2', order: 1, orderKey: 'a1', type: 'information', title: 'Second' },
  ],
} as Flow

const model = () => {
  const { objects, diagrams, groups, decisionRecords, comments, flows } = useModelStore.getState()
  return JSON.stringify({ objects, diagrams, groups, decisionRecords, comments, flows })
}
const opening = () => act(() => useAutomergeStatus.getState().beginWorkspaceSwitch())
const opened = () => act(() => useAutomergeStatus.getState().markWorkspaceProjected('l1/v1'))
const button = (id: string) => screen.getByTestId(id) as HTMLButtonElement
const onAdd = vi.fn()
const startLayout = vi.fn(async () => {})

interface Place {
  name: string
  ui: () => ReactElement
  /** Bring the control on screen while the page is open. */
  reach?: () => void
  control: () => HTMLElement
  gesture: (control: HTMLElement) => void
  /** What the gesture does once open, when it is not a change of the model. */
  worked?: () => boolean
}

const click = (el: HTMLElement) => { fireEvent.click(el) }
/** A person cannot type into a disabled field; `fireEvent` can. */
const typeInto = (value: string) => (el: HTMLElement) => {
  if (!el.matches(':disabled')) fireEvent.change(el, { target: { value } })
}

const PLACES: Place[] = [
  {
    name: 'the Add button of a page',
    ui: () => (
      <WorkspacePill
        searchPlaceholder=""
        searchValue=""
        onSearchChange={() => {}}
        add={{ label: 'New', onClick: onAdd, testId: 'add', locked: useAutomergeStatus.getState().projectedWorkspace === null }}
      />
    ),
    control: () => button('add'),
    gesture: click,
    worked: () => onAdd.mock.calls.length > 0,
  },
  {
    name: 'New diagram in the workspace menu',
    ui: () => <OrgSwitcherMenu />,
    reach: () => click(button('nav-menu')),
    control: () => button('create-diagram-context'),
    gesture: click,
  },
  {
    name: 'Create diagram from a shape',
    ui: () => <ExpandMenu object={sys} x={0} y={0} onClose={() => {}} />,
    reach: () => click(button('expand-create-open')),
    control: () => button('expand-create-submit'),
    gesture: click,
  },
  {
    name: 'the button that opens the form of a new diagram, from a shape',
    ui: () => <ExpandMenu object={sys} x={0} y={0} onClose={() => {}} />,
    control: () => button('expand-create-open'),
    gesture: click,
    worked: () => screen.queryByTestId('expand-create-input') !== null,
  },
  {
    name: 'New record in the decision records',
    ui: () => <DecisionRecordsView />,
    control: () => button('adr-create'),
    gesture: click,
  },
  {
    name: 'the title of a decision record',
    ui: () => <ADRDetail />,
    control: () => screen.getByDisplayValue('Use S3'),
    gesture: typeInto('Use GCS'),
  },
  {
    name: 'the delete of a decision record, its question already open',
    ui: () => <ADRDetail />,
    reach: () => click(button('adr-delete-button')),
    control: () => button('adr-delete-confirm-button'),
    gesture: click,
  },
  {
    name: 'Auto-layout beside the canvas',
    ui: () => <CanvasToolbar leftSidebarOpen={false} />,
    control: () => button('auto-layout'),
    gesture: click,
    worked: () => startLayout.mock.calls.length > 0,
  },
  {
    name: 'Resolve in the comments list',
    ui: () => <CommentsPanel />,
    control: () => within(screen.getByTestId('comment-row')).getByRole('button'),
    gesture: click,
  },
  {
    name: 'a step title in the flow panel',
    ui: () => <FlowPanel />,
    control: () => screen.getByDisplayValue('First'),
    gesture: typeInto('Changed'),
  },
  {
    name: 'Restore in the diagram history',
    ui: () => <DiagramHistoryPanel />,
    control: () => button('checkpoint-restore-cp'),
    gesture: click,
  },
  {
    name: 'Restore on an entry of the diagram history',
    ui: () => <DiagramHistoryPanel />,
    control: () => within(screen.getByTestId('history-list')).getAllByText('misc.diagramHistory.restore').at(-1)!.closest('button')!,
    gesture: click,
  },
]

beforeEach(() => {
  onAdd.mockClear()
  startLayout.mockClear()
  useAutoLayoutStore.setState({ start: startLayout } as never)
  useAuthStore.setState({ user: { id: 'me', email: 'me@example.com', name: null, isPlatformAdmin: false } } as never)
  useModelStore.setState({
    objects: [sys], groups: [], connections: [], diagrams: [diagram], domains: [], tags: [], flows: [flow],
    decisionRecords: [adr], comments: [comment], currentDiagramId: 'd1', selectedItems: [], workspaceReadOnly: false,
  })
  useUIStore.setState({
    selectedADRId: 'adr', historyOpen: true, currentFlowId: 'f1', currentFlowStepIndex: 0, flowEditMode: true,
    commentsPanelOpen: true,
  } as never)
  opened()
})
afterEach(cleanup)

describe.each(PLACES)('while the page opens: $name', ({ ui, reach, control, gesture, worked }) => {
  it('is greyed with the reason and writes nothing; then it works', () => {
    const view = render(ui())
    reach?.()
    opening()
    view.rerender(ui())
    const before = model()
    expect(control().matches(':disabled')).toBe(true)
    expect(control().closest(`[title="${HINT}"]`)).toBeTruthy()
    gesture(control())
    expect(model()).toBe(before)
    expect(worked?.() ?? false).toBe(false)

    opened()
    view.rerender(ui())
    expect(control().matches(':disabled')).toBe(false)
    gesture(control())
    expect(worked ? worked() : model() !== before).toBe(true)
  })
})

describe.each(PLACES)('after a failed opening, or a stalled one: $name', ({ ui, reach, control }) => {
  it.each(['failed', 'stalled'])('%s: stays greyed, with another reason, and works if the workspace opens after all', (how) => {
    const view = render(ui())
    reach?.()
    opening()
    act(() => how === 'failed'
      ? useAutomergeStatus.getState().setStatus('error', 'no answer', 'server-unreachable')
      : useAutomergeStatus.setState({ openingStalled: true }))
    view.rerender(ui())
    expect(control().matches(':disabled')).toBe(true)
    expect(control().closest('[title="layoutNav.shell.notOpenHint"]')).toBeTruthy()
    opened()
    view.rerender(ui())
    expect(control().matches(':disabled')).toBe(false)
  })
})

describe('while the page opens: gestures without a button', () => {
  it('Enter in the name of a new diagram creates nothing and keeps the text', () => {
    render(<ExpandMenu object={sys} x={0} y={0} onClose={() => {}} />)
    click(button('expand-create-open'))
    const input = screen.getByTestId('expand-create-input') as HTMLInputElement
    fireEvent.change(input, { target: { value: 'Payments' } })
    opening()
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(useModelStore.getState().diagrams).toHaveLength(1)
    expect(input.value).toBe('Payments')
    opened()
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(useModelStore.getState().diagrams.map((d) => d.name)).toContain('Payments')
  })

  it('a flow step dragged before, dropped after the page opens again, does not move', () => {
    render(<FlowPanel />)
    const row = (title: string) => screen.getByDisplayValue(title).closest('[draggable]')!
    const before = model()
    fireEvent.dragStart(row('Second'), { dataTransfer: { effectAllowed: '' } })
    opening()
    expect(row('First').getAttribute('draggable')).toBe('false')
    fireEvent.drop(row('First'))
    expect(model()).toBe(before)
  })

  it('the rich editor of a decision record gives way to the text', () => {
    render(<ADRDetail />)
    click(button('adr-edit-button'))
    expect(screen.getByTestId('rich-editor')).toBeTruthy()
    opening()
    expect(screen.queryByTestId('rich-editor')).toBeNull()
  })
})
