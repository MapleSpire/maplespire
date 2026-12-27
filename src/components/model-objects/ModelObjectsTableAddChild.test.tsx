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
import { useModelStore } from '../../stores/modelStore'
import { useUIStore } from '../../stores/uiStore'
import type { C4Object } from '../../types'

vi.mock('react-i18next', async (importOriginal) => ({
  ...await importOriginal<typeof import('react-i18next')>(),
  useTranslation: () => ({ t: (key: string) => key }),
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

  it('offers no child before the bridge has wired the store to the documents', async () => {
    useAutomergeStatus.setState({ projectedWorkspace: null })
    render(<ModelObjectsTable />)
    await openMenu('sys')
    expect(screen.queryByTestId('mo-row-add-app-sys')).toBeNull()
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
