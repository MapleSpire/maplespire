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
 * A System, App or Store without a child has no disclosure, so the inline add
 * rows never appear under it: the row menu is how its FIRST child is added.
 * The table and its tree are real here; only the virtualizer is replaced,
 * because jsdom gives it no height.
 */

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ModelObjectsTable } from './ModelObjectsTable'
import { useAutomergeStatus } from '../../stores/automergeStatusStore'
import { useAuthStore } from '../../stores/authStore'
import { useModelStore } from '../../stores/modelStore'
import { useUIStore } from '../../stores/uiStore'
import { getModelQuery } from '../../lib/modelQuery'
import type { C4Object } from '../../types'

vi.mock('react-i18next', async (importOriginal) => ({
  ...await importOriginal<typeof import('react-i18next')>(),
  useTranslation: () => ({ t: (key: string) => key }),
}))
const bootFromServer = vi.hoisted(() => ({ active: true }))
vi.mock('../../lib/automerge/bridge', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../lib/automerge/bridge')>(),
  isBootFromServerActive: () => bootFromServer.active,
}))
vi.mock('../common/VirtualList', () => ({
  useVirtualRows: ({ count }: { count: number }) => ({
    virtualItems: Array.from({ length: count }, (_, index) => ({ index, key: index, start: 0, end: 0 })),
    totalSize: 0,
    measureElement: () => undefined,
  }),
}))

const object = (id: string, type: C4Object['type']): C4Object => ({
  id, type, name: id, position: { x: 0, y: 0 }, size: { width: 10, height: 10 },
  tagAssignments: {}, tagOrder: [], scope: 'internal', status: 'live', properties: {},
})

const childrenOf = (parentId: string) =>
  useModelStore.getState().objects.filter((candidate) => candidate.parentId === parentId)

async function openMenu(id: string) {
  fireEvent.click(await screen.findByTestId(`mo-row-menu-${id}`))
}

describe('Model Objects: adding the first child from the row menu', () => {
  beforeEach(() => {
    useAuthStore.setState({ config: { stage: 'off', devLogin: false }, loading: false })
    useAutomergeStatus.setState({ projectedWorkspace: 'default/current' })
    useModelStore.setState({
      objects: [object('sys', 'system'), object('app', 'app'), object('store', 'store'), object('actor', 'actor')],
      groups: [], connections: [], diagrams: [], domains: [], tags: [], selectedItems: [],
      currentDiagramId: null, workspaceReadOnly: false,
    })
    useUIStore.setState({
      modelObjectsSearchQuery: '', modelObjectsFilter: { types: [], tagIds: [] },
      modelObjectsDomainId: null, modelObjectsExpandedIds: [],
    })
  })

  afterEach(cleanup)

  it.each([
    ['sys', 'app'],
    ['sys', 'store'],
    ['app', 'component'],
    ['store', 'component'],
  ] as const)('%s gets a first %s, shown under it', async (parentId, childType) => {
    render(<ModelObjectsTable />)
    await openMenu(parentId)
    fireEvent.click(screen.getByTestId(`mo-row-add-${childType}-${parentId}`))

    const children = childrenOf(parentId)
    expect(children.map((child) => child.type)).toEqual([childType])
    expect(useUIStore.getState().modelObjectsExpandedIds).toContain(parentId)
    expect(await screen.findByTestId(`mo-row-${children[0].id}`)).toBeTruthy()
    expect(useModelStore.getState().selectedItems).toEqual([{ type: 'object', id: children[0].id }])
  })

  it('offers only the child types the model allows', async () => {
    render(<ModelObjectsTable />)
    const offered = async (id: string) => {
      await openMenu(id)
      const types = ['system', 'app', 'store', 'component', 'actor']
        .filter((type) => screen.queryByTestId(`mo-row-add-${type}-${id}`))
      await openMenu(id)
      return types
    }
    expect(await offered('sys')).toEqual(['app', 'store'])
    expect(await offered('app')).toEqual(['component'])
    expect(await offered('store')).toEqual(['component'])
    expect(await offered('actor')).toEqual([])
  })

  it('offers no row menu at all to a view-only session', async () => {
    useModelStore.setState({ workspaceReadOnly: true })
    render(<ModelObjectsTable />)
    await screen.findByTestId('mo-row-sys')
    expect(screen.queryByTestId('mo-row-menu-sys')).toBeNull()
  })

  it('greys every edit before the bridge has wired the store to the documents', async () => {
    useAutomergeStatus.getState().beginWorkspaceSwitch()
    useUIStore.setState({ modelObjectsExpandedIds: ['sys'] })
    useModelStore.setState({
      domains: [{ id: 'dom', name: 'Sales' }],
      objects: [object('sys', 'system'), { ...object('app', 'app'), parentId: 'sys' }, object('sys2', 'system')],
    })
    const before = useModelStore.getState().objects
    render(<ModelObjectsTable />)
    await openMenu('app')
    const row = screen.getByTestId('mo-row-app')
    const edits = () => [
      screen.getByTestId('mo-row-add-component-app'),
      screen.getByText('dataViewsB.table.rowMenu.duplicate').closest('button')!,
      screen.getByTestId('mo-row-delete-app'),
      screen.getByTestId('mo-inline-add-app-sys'),
      [...row.querySelectorAll('button')].find((b) => b.textContent === '—')!,
    ] as HTMLButtonElement[]
    expect(edits().map((b) => b.disabled)).toEqual([true, true, true, true, true])
    expect(edits().map((b) => b.title)).toEqual(Array(5).fill('layoutNav.shell.openingHint'))
    expect(row.getAttribute('draggable')).toBe('false')
    for (const b of edits()) fireEvent.click(b)
    expect(useModelStore.getState().objects).toBe(before)

    act(() => useAutomergeStatus.getState().markWorkspaceProjected('l1/v1'))
    expect(edits().map((b) => b.disabled)).toEqual([false, false, false, false, false])
    expect(row.getAttribute('draggable')).toBe('true')
  })

  it('after a FAILED opening offers only the delete of an object: the one edit measured as kept', async () => {
    useAutomergeStatus.getState().beginWorkspaceSwitch()
    useAutomergeStatus.getState().setStatus('error')
    useModelStore.setState({ groups: [{ id: 'grp', name: 'Team', objectIds: [], position: { x: 0, y: 0 }, size: { width: 1, height: 1 } } as never] })
    render(<ModelObjectsTable />)
    const disabled = (id: string) => (screen.getByTestId(id) as HTMLButtonElement).disabled
    await openMenu('sys')
    expect(disabled('mo-row-delete-sys')).toBe(false)
    expect(disabled('mo-row-add-app-sys')).toBe(true)
    expect((screen.getByText('dataViewsB.table.rowMenu.duplicate').closest('button') as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getByTestId('opening-note').textContent).toBe('layoutNav.shell.notOpenHint')
    await openMenu('sys')
    await openMenu('grp')
    expect(disabled('mo-row-delete-grp')).toBe(true)
  })

  // The real tombstone records nothing then (no root resolved, or the old boot).
  it('after a failure the bridge cannot record a delete in, greys that one too', async () => {
    bootFromServer.active = false
    try {
      useAutomergeStatus.getState().beginWorkspaceSwitch()
      useAutomergeStatus.getState().setStatus('error')
      render(<ModelObjectsTable />)
      await openMenu('sys')
      expect((screen.getByTestId('mo-row-delete-sys') as HTMLButtonElement).disabled).toBe(true)
    } finally {
      bootFromServer.active = true
    }
  })

  it.each(['row', 'root'])('a drag begun before the workspace opens again writes nothing when dropped on the %s', async (where) => {
    useModelStore.setState({ objects: [object('sys', 'system'), { ...object('app', 'app'), parentId: 'sys' }, object('sys2', 'system')] })
    useUIStore.setState({ modelObjectsExpandedIds: ['sys'] })
    render(<ModelObjectsTable />)
    const drop = async () => {
      const dataTransfer = { setData: () => {}, effectAllowed: '', dropEffect: '' }
      fireEvent.dragStart(await screen.findByTestId('mo-row-app'), { dataTransfer })
      return () => fireEvent.drop(where === 'row' ? screen.getByTestId('mo-row-sys2') : screen.getByTestId('mo-table-scroll'), { dataTransfer })
    }
    const parent = () => useModelStore.getState().objects.find((o) => o.id === 'app')!.parentId
    const release = await drop()
    act(() => useAutomergeStatus.getState().beginWorkspaceSwitch())
    await act(async () => { release() })
    expect(parent()).toBe('sys')

    act(() => useAutomergeStatus.getState().markWorkspaceProjected('l1/v1'))
    const again = await drop()
    await act(async () => { again() })
    expect(parent()).toBe(where === 'row' ? 'sys2' : undefined)
  })

  it.each(['row', 'root', 'domain'])('an off-window object still being read when the workspace closes is not written (%s)', async (where) => {
    const app = { ...object('app', 'app'), parentId: 'sys' }
    useModelStore.setState({
      objects: [object('sys', 'system'), app, object('sys2', 'system')], domains: [{ id: 'dom', name: 'Sales' }],
    })
    useUIStore.setState({ modelObjectsExpandedIds: ['sys'] })
    const real = useModelStore.getState().updateObject
    const updateObject = vi.fn()
    useModelStore.setState({ updateObject })
    let answer: (o: C4Object) => void = () => {}
    const reads = vi.spyOn(getModelQuery(), 'object').mockImplementation(() => new Promise((resolve) => { answer = resolve }))
    try {
      for (const closes of [true, false]) {
        reads.mockClear()
        const view = render(<ModelObjectsTable />)
        const dataTransfer = { setData: () => {}, effectAllowed: '', dropEffect: '' }
        const appRow = await screen.findByTestId('mo-row-app')
        const target = where === 'row' ? screen.getByTestId('mo-row-sys2') : screen.getByTestId('mo-table-scroll')
        if (where === 'domain') fireEvent.click([...appRow.querySelectorAll('button')].find((b) => b.textContent === '—')!)
        else fireEvent.dragStart(appRow, { dataTransfer })
        // It leaves the resident window as the gesture ends, in the same task.
        await act(async () => {
          useModelStore.setState({ objects: useModelStore.getState().objects.filter((o) => o.id !== 'app') })
          if (where === 'domain') fireEvent.change(appRow.querySelector('select')!, { target: { value: 'dom' } })
          else fireEvent.drop(target, { dataTransfer })
        })
        expect(reads).toHaveBeenCalledWith('app')
        if (closes) act(() => useAutomergeStatus.getState().beginWorkspaceSwitch())
        await act(async () => answer(app))
        expect(updateObject).toHaveBeenCalledTimes(closes ? 0 : 1)
        view.unmount()
        useModelStore.setState({ objects: [object('sys', 'system'), app, object('sys2', 'system')] })
        useAutomergeStatus.getState().markWorkspaceProjected('l1/v1')
      }
    } finally {
      reads.mockRestore()
      useModelStore.setState({ updateObject: real })
    }
  })

  it('a domain list already open greys with the rest', async () => {
    useModelStore.setState({ objects: [object('sys', 'system')], domains: [{ id: 'dom', name: 'Sales' }] })
    render(<ModelObjectsTable />)
    const row = await screen.findByTestId('mo-row-sys')
    fireEvent.click([...row.querySelectorAll('button')].find((b) => b.textContent === '—')!)
    expect(row.querySelector('select')!.disabled).toBe(false)
    act(() => useAutomergeStatus.getState().beginWorkspaceSwitch())
    expect(row.querySelector('select')!.disabled).toBe(true)
  })

  it('says where each nested search result lives, and nothing for a root or in the tree', async () => {
    useModelStore.setState({
      objects: [
        { ...object('sys', 'system'), name: 'Shop' },
        { ...object('api', 'app'), name: 'Orders API', parentId: 'sys' },
        { ...object('cart', 'component'), name: 'Needle cart', parentId: 'api' },
        { ...object('root', 'system'), name: 'Needle root' },
      ],
    })
    render(<ModelObjectsTable />)
    await screen.findByTestId('mo-row-sys')
    expect(screen.queryByTestId('mo-path-sys')).toBeNull()

    act(() => useUIStore.setState({ modelObjectsSearchQuery: 'needle' }))
    expect((await screen.findByTestId('mo-path-cart')).textContent).toBe('Shop › Orders API')
    // The column cuts a long one: the whole location stays readable on hover.
    expect(screen.getByTestId('mo-path-cart').getAttribute('title')).toBe('Shop › Orders API')
    expect(screen.getByTestId('mo-row-root')).toBeTruthy()
    expect(screen.queryByTestId('mo-path-root')).toBeNull()
  })

  it('keeps an expanded parent expanded when it gets another child', async () => {
    render(<ModelObjectsTable />)
    for (const childType of ['app', 'store'] as const) {
      await openMenu('sys')
      fireEvent.click(screen.getByTestId(`mo-row-add-${childType}-sys`))
      await waitFor(() => expect(useUIStore.getState().modelObjectsExpandedIds).toContain('sys'))
    }
    for (const child of childrenOf('sys')) expect(await screen.findByTestId(`mo-row-${child.id}`)).toBeTruthy()
    expect(childrenOf('sys')).toHaveLength(2)
  })
})
