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
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { __setWorkspaceKvBaseForTest, createMemoryKvStore } from '../../lib/modelQuery/kvStore'
import type { C4Object, Connection, DecisionRecord, Diagram, Group } from '../../types'
import { useAutomergeStatus } from '../../stores/automergeStatusStore'
import { useModelStore } from '../../stores/modelStore'
import { useUIStore } from '../../stores/uiStore'
import { RightSidebar } from './RightSidebar'
import { __setModelQueryForTest } from '../../lib/modelQuery'
import { residentModelQuery } from '../../lib/modelQuery/resident'
import { setWorkspaceSummaryActive } from '../../lib/modelQuery/summaryTier'
import { shapePreferenceOf } from '../../lib/layout/router'

const mocks = vi.hoisted(() => ({
  fetchLinkMetadataTitle: vi.fn(),
  fetchDecisionRecordPage: vi.fn(),
  fetchDecisionRecordDetail: vi.fn(),
  seedConnectionForEdit: vi.fn(),
}))
vi.mock('../../lib/linkMetadata', () => ({ fetchLinkMetadataTitle: mocks.fetchLinkMetadataTitle }))
// The real bridge, with the connection seed observed (a seed of a
// selection the user already left).
vi.mock('../../lib/automerge/bridge', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/automerge/bridge')>()
  return {
    ...actual,
    seedConnectionForEdit: (...args: Parameters<typeof actual.seedConnectionForEdit>) => {
      mocks.seedConnectionForEdit(...args)
      return actual.seedConnectionForEdit(...args)
    },
  }
})
vi.mock('../../lib/modelQuery/decisionRecords', () => ({
  fetchDecisionRecordPage: mocks.fetchDecisionRecordPage,
  fetchDecisionRecordDetail: mocks.fetchDecisionRecordDetail,
}))

const shape: C4Object = {
  id: 'shape-a',
  type: 'app',
  name: 'Payments API',
  description: 'Legacy compact description',
  position: { x: 0, y: 0 },
  size: { width: 180, height: 100 },
  tagAssignments: {},
  tagOrder: [],
  scope: 'internal',
  status: 'live',
  properties: {},
}

const connection: Connection = {
  id: 'connection-a-b',
  fromId: 'shape-a',
  toId: 'shape-b',
  label: 'publishes events',
  type: 'solid',
}

const diagram: Diagram = {
  id: 'diagram-1',
  name: 'Payments',
  type: 'container',
  objectIds: ['shape-a', 'shape-b'],
  connectionIds: ['connection-a-b'],
  groupIds: [],
}

const linkedDecision: DecisionRecord = {
  id: 'adr-payments',
  number: 42,
  title: 'Standardize payment event delivery',
  summary: 'Use one delivery contract across the payment landscape.',
  status: 'approved',
  author: 'Architecture',
  createdAt: '2026-07-01T00:00:00.000Z',
  updatedAt: '2026-07-02T00:00:00.000Z',
  content: '## Decision\n\nUse the shared event contract.',
  related: [{
    id: 'adr-link-diagram', type: 'diagram', label: diagram.name, targetId: diagram.id,
  }],
}

describe('RightSidebar descriptions and connection metadata', () => {
  beforeEach(() => {
    // RightSidebar resolves relationship labels through the workspace index.
    // jsdom has no IndexedDB, so keep these tests on the same in-memory KvStore
    // contract used by the model-query unit tests.
    __setWorkspaceKvBaseForTest(createMemoryKvStore())
    mocks.fetchLinkMetadataTitle.mockReset()
    mocks.fetchDecisionRecordPage.mockReset()
    mocks.fetchDecisionRecordPage.mockResolvedValue({
      paged: true,
      serverFiltered: true,
      total: 0,
      limit: 20,
      nextCursor: null,
      nextOffset: null,
      detailsIncluded: false,
      items: [],
    })
    mocks.fetchDecisionRecordDetail.mockReset()
    mocks.fetchDecisionRecordDetail.mockResolvedValue(linkedDecision)
    useAutomergeStatus.setState({ editReady: true, visualReady: true, ready: true, status: 'ready' })
    useUIStore.setState({ rightSidebarOpen: true, currentView: 'diagram', propertyTab: 'details' })
    useModelStore.setState({
      objects: [shape, { ...shape, id: 'shape-b', name: 'Event bus' }],
      connections: [connection],
      diagrams: [diagram],
      groups: [],
      domains: [],
      tags: [],
      decisionRecords: [],
      comments: [],
      currentDiagramId: diagram.id,
      workspaceReadOnly: false,
      selectedItems: [],
    })
  })

  afterEach(() => {
    cleanup()
    vi.useRealTimers()
  })

  it('keeps the diagram settings locked until the diagram document is there; the name needs the open workspace only', () => {
    const themed: Diagram = { ...diagram, skinId: 'c4' }
    act(() => {
      useModelStore.setState({ diagrams: [themed] })
      useAutomergeStatus.setState({ editReady: false, projectedWorkspace: 'l1/v1' })
    })
    render(<RightSidebar />)
    const settings = () => [
      screen.getByTestId('diagram-skin-select'),
      screen.getByTestId('anim-style-sparkle'),
      ...screen.getAllByRole('switch'),
      ...screen.getAllByRole('radio'),
    ] as HTMLButtonElement[]
    expect(settings().length).toBeGreaterThanOrEqual(7)
    expect(settings().filter((control) => !control.disabled)).toEqual([])
    expect((screen.getByTestId('diagram-name') as HTMLInputElement).disabled).toBe(false)
    fireEvent.click(screen.getByTestId('anim-style-sparkle'))
    expect(useModelStore.getState().diagrams[0]).toEqual(themed)

    act(() => { useAutomergeStatus.setState({ editReady: true }) })
    expect(settings().filter((control) => control.disabled)).toEqual([])
    fireEvent.change(screen.getByTestId('diagram-skin-select'), { target: { value: 'studio' } })
    expect(useModelStore.getState().diagrams[0].skinId).toBe('studio')
  })

  it('leaves them open in a summary workspace, which keeps the choice until the document arrives', () => {
    setWorkspaceSummaryActive(true)
    try {
      useAutomergeStatus.setState({ editReady: false, projectedWorkspace: 'l1/v1' })
      render(<RightSidebar />)
      expect((screen.getByTestId('diagram-skin-select') as HTMLSelectElement).disabled).toBe(false)
    } finally {
      setWorkspaceSummaryActive(false)
    }
  })

  it('greys the diagram name until the workspace is open', () => {
    act(() => useAutomergeStatus.getState().beginWorkspaceSwitch())
    render(<RightSidebar />)
    const name = screen.getByTestId('diagram-name') as HTMLInputElement
    expect(name.disabled).toBe(true)
    expect(name.title).not.toBe('')
    setWorkspaceSummaryActive(true)
    try {
      cleanup()
      render(<RightSidebar />)
      expect((screen.getByTestId('diagram-skin-select') as HTMLSelectElement).disabled).toBe(true)
    } finally {
      setWorkspaceSummaryActive(false)
    }
    cleanup()
    render(<RightSidebar />)
    act(() => useAutomergeStatus.getState().markWorkspaceProjected('l1/v1'))
    expect((screen.getByTestId('diagram-name') as HTMLInputElement).disabled).toBe(false)
  })

  it('edits short and detailed shape descriptions independently', () => {
    useModelStore.setState({ selectedItems: [{ id: shape.id, type: 'object' }] })
    render(<RightSidebar />)

    const compact = screen.getByTestId('object-description') as HTMLTextAreaElement
    const detailed = screen.getByTestId('object-detailed-description') as HTMLTextAreaElement
    expect(compact.value).toBe('Legacy compact description')
    expect(detailed.value).toBe('')

    fireEvent.change(compact, { target: { value: 'Compact diagram label' } })
    expect(useModelStore.getState().objects[0].shortDescription).toBe('Compact diagram label')
    expect(useModelStore.getState().objects[0].description).toBe('')

    const markdown = `## Runbook\n\n${'Detailed documentation '.repeat(12)}`
    fireEvent.change(detailed, { target: { value: markdown } })
    expect(useModelStore.getState().objects[0].description).toBe(markdown)
    expect(useModelStore.getState().objects[0].shortDescription).toBe('Compact diagram label')
  })

  it('shows the short-description limit only while editing and constrains the domain selector', () => {
    useModelStore.setState({
      domains: [{ id: 'domain-with-a-long-name', name: 'Digital Banking Platform / Accounts' }],
      selectedItems: [{ id: shape.id, type: 'object' }],
    })
    render(<RightSidebar />)

    const compact = screen.getByTestId('object-description') as HTMLTextAreaElement
    const counter = `${compact.value.length} / 120`
    expect(screen.queryByText(counter)).toBeNull()

    fireEvent.focus(compact)
    expect(screen.getByText(counter)).toBeTruthy()
    fireEvent.blur(compact)
    expect(screen.queryByText(counter)).toBeNull()

    const domainSelect = screen.getByTestId('domain-select')
    expect(domainSelect.className).toContain('max-w-full')
    expect(domainSelect.className).toContain('min-w-0')
  })

  it('lists linked ADRs as a section, navigates to the selected ADR and removes the responsibilities placeholder', () => {
    useModelStore.setState({
      decisionRecords: [linkedDecision],
      selectedItems: [{ id: shape.id, type: 'object' }],
    })
    render(<RightSidebar />)

    expect(screen.queryByText('Responsibilities')).toBeNull()
    expect(screen.getByRole('button', { name: 'Technical decisions' })).toBeTruthy()

    fireEvent.click(screen.getByTestId(`technical-decision-${linkedDecision.id}`))
    expect(useUIStore.getState().selectedADRId).toBe(linkedDecision.id)
    expect(useUIStore.getState().currentView).toBe('decision-records')
  })

  it('shows and toggles a derived (lower) connection\'s anchor lock as its DIAGRAM routes it', () => {
    // A lower's routing is the diagram's `lowerRouting` (src/lib/diagrams/lowerRouting.ts);
    // reading the shared object, the button would show "unlocked" and re-lock on click.
    const lower: Connection = { id: 'lower:shape-a→shape-b', fromId: 'shape-a', toId: 'shape-b', type: 'dashed', kind: 'lower', label: '' }
    useModelStore.setState({
      connections: [connection, lower],
      diagrams: [{
        ...diagram,
        connectionIds: ['connection-a-b', lower.id],
        lowerRouting: { 'shape-a→shape-b': { fromAnchor: 4, lockedToAnchors: true } },
      }],
      selectedItems: [{ id: lower.id, type: 'connection' }],
    })
    render(<RightSidebar />)

    fireEvent.click(screen.getByTestId('connection-anchor-lock'))

    const entry = useModelStore.getState().diagrams[0].lowerRouting?.['shape-a→shape-b']
    expect(entry?.lockedToAnchors).toBe(false)
  })

  it('offers a line\'s shape and anchor lock only over the diagram that draws it', () => {
    const offered = () => ['connection-shape-straight', 'connection-anchor-lock'].map((id) => screen.queryByTestId(id) !== null)
    useModelStore.setState({ selectedItems: [{ id: connection.id, type: 'connection' }] })
    render(<RightSidebar />)
    expect(offered()).toEqual([true, true])

    // No diagram on screen: they would silently edit the last one opened.
    for (const currentView of ['connections', 'dependencies', 'model-objects'] as const) {
      act(() => useUIStore.setState({ currentView }))
      expect(offered(), currentView).toEqual([false, false])
      expect(screen.getByTestId('connection-line-dashed'), currentView).toBeTruthy()
    }

    // The diagram on screen does not draw it: they would edit the shared fallback.
    act(() => {
      useUIStore.setState({ currentView: 'diagram' })
      useModelStore.setState({ diagrams: [{ ...diagram, connectionIds: [] }] })
    })
    expect(offered()).toEqual([false, false])
  })

  it('exposes and persists description, tags, owners and technologies for a connection', () => {
    useModelStore.setState({ selectedItems: [{ id: connection.id, type: 'connection' }] })
    render(<RightSidebar />)

    expect(screen.getByTestId('connection-tags')).toBeTruthy()
    expect(screen.getByTestId('connection-owners')).toBeTruthy()
    expect(screen.getByTestId('connection-technologies')).toBeTruthy()

    const description = screen.getByTestId('connection-description') as HTMLTextAreaElement
    const markdown = '## Contract\n\nPublishes `OrderPlaced` with retry semantics.'
    fireEvent.change(description, { target: { value: markdown } })
    expect(useModelStore.getState().connections[0].description).toBe(markdown)

    useModelStore.getState().addTagToConnection(connection.id, 'risk-high', {
      tagId: 'risk-high', value: 'High', color: '#b42318', groupId: 'risk', groupName: 'Risk', catalogRevision: 1,
    })
    expect(useModelStore.getState().connections[0]).toMatchObject({
      tagAssignments: { 'risk-high': { tagId: 'risk-high' } },
      tagOrder: ['risk-high'],
    })
  })

  it('stores an optional link label, opens the URL in a new tab and enriches an empty label', async () => {
    vi.useFakeTimers()
    mocks.fetchLinkMetadataTitle.mockResolvedValue('Example documentation')
    useModelStore.setState({ selectedItems: [{ id: shape.id, type: 'object' }] })
    render(<RightSidebar />)

    fireEvent.click(screen.getByTestId('link-add'))
    const urlInput = screen.getByTestId('link-input') as HTMLInputElement
    fireEvent.change(urlInput, { target: { value: 'https://example.com/docs' } })
    expect(useModelStore.getState().objects[0].links).toEqual([{ url: 'https://example.com/docs' }])

    const openLink = screen.getByTestId('link-open') as HTMLAnchorElement
    expect(openLink.href).toBe('https://example.com/docs')
    expect(openLink.target).toBe('_blank')
    expect(openLink.rel).toContain('noopener')

    await act(async () => {
      await vi.advanceTimersByTimeAsync(700)
    })
    expect(mocks.fetchLinkMetadataTitle).toHaveBeenCalledWith('https://example.com/docs', expect.any(AbortSignal))
    expect((screen.getByTestId('link-label-input') as HTMLInputElement).value).toBe('Example documentation')
    expect(useModelStore.getState().objects[0].links).toEqual([
      { url: 'https://example.com/docs', label: 'Example documentation' },
    ])
    fireEvent.change(screen.getByTestId('link-label-input'), { target: { value: 'API reference' } })
    expect(useModelStore.getState().objects[0].links).toEqual([
      { url: 'https://example.com/docs', label: 'API reference' },
    ])
    vi.useRealTimers()
  })

  it('does not cancel metadata lookup for one link when a sibling label arrives first', async () => {
    vi.useFakeTimers()
    let resolveFirst!: (title: string) => void
    let resolveSecond!: (title: string) => void
    let secondAborted = false
    mocks.fetchLinkMetadataTitle.mockImplementation((url: string, signal?: AbortSignal) => new Promise<string>((resolve, reject) => {
      if (url.includes('first.example')) {
        resolveFirst = resolve
        return
      }
      resolveSecond = resolve
      signal?.addEventListener('abort', () => {
        secondAborted = true
        reject(new Error('aborted'))
      })
    }))
    useModelStore.setState({
      objects: [{
        ...shape,
        links: [{ url: 'https://first.example/docs' }, { url: 'https://nodejs.org' }],
      }, { ...shape, id: 'shape-b', name: 'Event bus' }],
      selectedItems: [{ id: shape.id, type: 'object' }],
    })
    render(<RightSidebar />)

    await act(async () => {
      await vi.advanceTimersByTimeAsync(700)
    })
    expect(mocks.fetchLinkMetadataTitle).toHaveBeenCalledTimes(2)

    await act(async () => resolveFirst('First documentation'))
    expect((screen.getAllByTestId('link-label-input')[0] as HTMLInputElement).value).toBe('First documentation')
    expect(secondAborted).toBe(false)

    await act(async () => resolveSecond('Node.js — Run JavaScript Everywhere'))
    expect((screen.getAllByTestId('link-label-input')[1] as HTMLInputElement).value)
      .toBe('Node.js — Run JavaScript Everywhere')
  })

  it('shows a diagram without a line shape as Automatic, and lets the user come back to it', () => {
    render(<RightSidebar />)
    const pressed = () => ['Automatic', 'Curved', 'Straight'].filter((name) => screen.getByRole('radio', { name }).getAttribute('aria-checked') === 'true')
    const preference = () => shapePreferenceOf(useModelStore.getState().diagrams[0])
    expect([pressed(), preference()]).toEqual([['Automatic'], 'auto'])
    fireEvent.click(screen.getByRole('radio', { name: 'Curved' }))
    expect([pressed(), preference()]).toEqual([['Curved'], 'curved'])
    fireEvent.click(screen.getByRole('radio', { name: 'Automatic' }))
    expect([pressed(), preference()]).toEqual([['Automatic'], 'auto'])
  })

  it('keeps legacy URL strings clickable and displays a saved label in read-only mode', () => {
    useModelStore.setState({
      workspaceReadOnly: true,
      objects: [{ ...shape, links: [{ url: 'https://example.com/runbook', label: 'Operations runbook' }] }],
      selectedItems: [{ id: shape.id, type: 'object' }],
    })
    render(<RightSidebar />)

    const anchor = screen.getByTestId('link-anchor') as HTMLAnchorElement
    expect(anchor.textContent).toContain('Operations runbook')
    expect(anchor.textContent).toContain('https://example.com/runbook')
    expect(anchor.target).toBe('_blank')

    cleanup()
    useModelStore.setState({
      workspaceReadOnly: true,
      objects: [{ ...shape, links: ['https://example.com/legacy'] }],
      selectedItems: [{ id: shape.id, type: 'object' }],
    })
    render(<RightSidebar />)
    expect((screen.getByTestId('link-anchor') as HTMLAnchorElement).href).toBe('https://example.com/legacy')
  })
})

/**
 * The auto-size switch.
 *
 * `autoSize` drives the canvas: `false` honours stored geometry, anything else
 * derives the box from the members, and every manual resize or drag writes
 * `false`. This switch is the way BACK to auto once a group has been resized by
 * hand.
 *
 * Two shapes cannot honour the flag, and the panel refuses rather than offering
 * a control the canvas will ignore (`CanvasEngine.computeGroupBounds`): a parent
 * wrapper always hugs its members, and a group with no members here has no
 * member box to derive.
 */
describe('group auto-size switch', () => {
  // This describe needs its own setup: a sibling describe's beforeEach/afterEach
  // do not apply here, and without cleanup the renders accumulate until
  // `getByRole` reports multiple matches.
  beforeEach(() => {
    __setWorkspaceKvBaseForTest(createMemoryKvStore())
    mocks.fetchDecisionRecordPage.mockResolvedValue({
      paged: true, serverFiltered: true, total: 0, limit: 20,
      nextCursor: null, nextOffset: null, detailsIncluded: false, items: [],
    })
    useAutomergeStatus.setState({ editReady: true, visualReady: true, ready: true, status: 'ready' })
    useUIStore.setState({ rightSidebarOpen: true, currentView: 'diagram', propertyTab: 'details' })
    useModelStore.setState({
      objects: [shape, { ...shape, id: 'shape-b', name: 'Event bus' }],
      connections: [], diagrams: [diagram], groups: [], domains: [], tags: [],
      decisionRecords: [], comments: [],
      currentDiagramId: diagram.id, workspaceReadOnly: false, selectedItems: [],
    })
  })
  afterEach(cleanup)

  const group = (over: Partial<Group> = {}): Group => ({
    id: 'grp-1', name: 'Payments zone', color: '#888',
    objectIds: ['shape-a'], tagAssignments: {}, tagOrder: [], ...over,
  })
  const showGroup = (g: Group) => {
    useModelStore.setState({
      groups: [g],
      diagrams: [{ ...diagram, groupIds: [g.id] }],
      selectedItems: [{ id: g.id, type: 'group' }],
    })
    render(<RightSidebar />)
    return screen.getByRole('switch', { name: 'Auto-size' })
  }

  it('is ON when the flag has never been set — the canvas treats undefined as auto', () => {
    expect(showGroup(group()).getAttribute('aria-checked')).toBe('true')
  })

  it('is OFF for a group that was resized by hand, and turns back ON', () => {
    const toggle = showGroup(group({ autoSize: false, position: { x: 5, y: 5 }, size: { width: 300, height: 200 } }))
    expect(toggle.getAttribute('aria-checked')).toBe('false')

    fireEvent.click(toggle)
    expect(useModelStore.getState().groups[0].autoSize).toBe(true)
  })

  it('writes false when switched off, which is what stops it following members', () => {
    fireEvent.click(showGroup(group()))
    expect(useModelStore.getState().groups[0].autoSize).toBe(false)
  })

  it('refuses on a parent wrapper, which always hugs its members whatever the flag says', () => {
    const toggle = showGroup(group({ parentObjectId: 'shape-b' }))
    expect((toggle as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getByText('always fits its members')).toBeTruthy()
  })

  it('refuses on a group with no members here, which has no box to derive', () => {
    const toggle = showGroup(group({ objectIds: [] }))
    expect((toggle as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getByText('no members on this diagram')).toBeTruthy()
  })

  it('refuses in a read-only workspace', () => {
    useModelStore.setState({ workspaceReadOnly: true })
    expect((showGroup(group()) as HTMLButtonElement).disabled).toBe(true)
  })
})

// Per-diagram scope (2026-10-21): the panel shows the scope ON the active
// diagram, writes the override there (never the model default), and Reset
// clears the override instead of pinning a value.
describe('RightSidebar per-diagram scope', () => {
  const host: C4Object = { ...shape, id: 'host', name: 'Host system', type: 'system' }
  const neighbour: C4Object = { ...shape, id: 'neighbour', name: 'Neighbour' }
  const drill: Diagram = {
    id: 'drill', name: 'Host containers', type: 'container', parentObjectId: 'host',
    objectIds: ['neighbour'], connectionIds: [], groupIds: [],
  }
  // Options are [internal, external]; the chosen one's index.
  const pressedIndex = (testId: string) =>
    Array.from(screen.getByTestId(testId).querySelectorAll('button'))
      .findIndex((b) => b.getAttribute('aria-checked') === 'true')
  const press = (testId: string, index: number) =>
    fireEvent.click(screen.getByTestId(testId).querySelectorAll('button')[index])

  beforeEach(() => {
    __setWorkspaceKvBaseForTest(createMemoryKvStore())
    mocks.fetchDecisionRecordPage.mockResolvedValue({
      paged: true, serverFiltered: true, total: 0, limit: 20, nextCursor: null, nextOffset: null,
      detailsIncluded: false, items: [],
    })
    useAutomergeStatus.setState({ editReady: true, visualReady: true, ready: true, status: 'ready' })
    useUIStore.setState({ rightSidebarOpen: true, currentView: 'diagram', propertyTab: 'details' })
    useModelStore.setState({
      objects: [host, neighbour], connections: [], diagrams: [drill], groups: [], domains: [], tags: [],
      decisionRecords: [], comments: [], currentDiagramId: 'drill', workspaceReadOnly: false,
      selectedItems: [{ id: 'neighbour', type: 'object' }],
    })
  })
  afterEach(() => cleanup())

  it('shows the boundary verdict, writes an override on the diagram only, and Reset clears it', () => {
    render(<RightSidebar />)
    // neighbour is outside host's drill-down: external HERE, default internal.
    expect(pressedIndex('scope-on-diagram')).toBe(1)
    expect(pressedIndex('scope-default')).toBe(0)
    expect(screen.getByTestId('scope-source').querySelector('button')).toBeNull()

    act(() => press('scope-on-diagram', 0)) // Internal, on this diagram
    const state = useModelStore.getState()
    expect(state.diagrams[0].objectScopes).toEqual({ neighbour: 'internal' })
    expect(state.objects.find((o) => o.id === 'neighbour')!.scope).toBe('internal')
    expect(pressedIndex('scope-on-diagram')).toBe(0)

    const reset = screen.getByTestId('scope-source').querySelector('button')!
    act(() => fireEvent.click(reset))
    expect(useModelStore.getState().diagrams[0].objectScopes).toEqual({})
    expect(pressedIndex('scope-on-diagram')).toBe(1)
  })

  it('hides the per-diagram row for an object that is not on the active diagram', () => {
    useModelStore.setState({ selectedItems: [{ id: 'host', type: 'object' }] })
    render(<RightSidebar />)
    expect(screen.queryByTestId('scope-on-diagram')).toBeNull()
    expect(screen.getByTestId('scope-default')).toBeTruthy()
  })
})

// An off-window connection is now read from the SERVER, which can answer
// late. A late answer for a connection the user has since left must not replace
// the one selected after it.
describe('RightSidebar: an off-window connection read late', () => {
  const late = (id: string, label: string): Connection => ({ id, fromId: 'x', toId: 'y', label, type: 'solid' })
  let answers: Map<string, (c: Connection | undefined) => void>
  let signals: Map<string, AbortSignal | undefined>
  beforeEach(() => {
    __setWorkspaceKvBaseForTest(createMemoryKvStore())
    answers = new Map()
    signals = new Map()
    __setModelQueryForTest({
      ...residentModelQuery,
      connection: (id: string, signal?: AbortSignal) => new Promise<Connection | undefined>((resolve) => {
        answers.set(id, resolve)
        signals.set(id, signal)
      }),
      lookupMany: async () => new Map(),
    })
    useAutomergeStatus.setState({ editReady: true, visualReady: true, ready: true, status: 'ready' })
    useUIStore.setState({ rightSidebarOpen: true, currentView: 'connections', propertyTab: 'details' })
    useModelStore.setState({
      objects: [], connections: [], diagrams: [], groups: [], domains: [], tags: [], decisionRecords: [], comments: [],
      currentDiagramId: null, workspaceReadOnly: false, selectedItems: [{ id: 'first', type: 'connection' }],
    })
  })
  afterEach(() => {
    cleanup()
    __setModelQueryForTest(null)
  })

  it('shows the connection selected LAST, whatever order the answers arrive in', async () => {
    render(<RightSidebar />)
    expect(answers.has('first'), 'void-run guard: the first selection was asked for').toBe(true)
    expect(signals.get('first')?.aborted, 'asked with a signal, live while selected').toBe(false)
    act(() => useModelStore.setState({ selectedItems: [{ id: 'second', type: 'connection' }] }))
    expect(signals.get('first')?.aborted, 'leaving the selection aborts its request').toBe(true)
    expect(signals.get('second')?.aborted).toBe(false)
    await act(async () => { answers.get('second')!(late('second', 'the one selected now')) })
    expect((screen.getByTestId('connection-label') as HTMLInputElement).value).toBe('the one selected now')
    await act(async () => { answers.get('first')!(late('first', 'the one left behind')) })
    expect((screen.getByTestId('connection-label') as HTMLInputElement).value).toBe('the one selected now')
  })

  it('never seeds for edit a connection the user already left', async () => {
    mocks.seedConnectionForEdit.mockClear()
    render(<RightSidebar />)
    act(() => useModelStore.setState({ selectedItems: [{ id: 'second', type: 'connection' }] }))
    await act(async () => { answers.get('first')!(late('first', 'the one left behind')) })
    await act(async () => { answers.get('second')!(late('second', 'the one selected now')) })
    const seeded = mocks.seedConnectionForEdit.mock.calls.map(([c]) => (c as Connection).id)
    expect(seeded, 'void-run guard: the current selection is seeded').toContain('second')
    expect(seeded, 'the abandoned selection is not seeded').not.toContain('first')
  })
})
