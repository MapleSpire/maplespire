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
 * Offline, the tree pages come from the browser cache, which nothing fills with
 * this tab's edits: a child created offline was in the store and nowhere in the
 * tree. The hook adds what the store holds to the pages it already has.
 */

import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { __setModelQueryForTest, residentModelQuery } from '../../lib/modelQuery'
import type { ObjectExplorerRow } from '../../lib/modelQuery/types'
import { useAuthStore } from '../../stores/authStore'
import { useModelStore } from '../../stores/modelStore'
import type { C4Object } from '../../types'
import { useObjectExplorer } from './useObjectExplorer'

const row = (id: string, parentId: string | null = null, childCount = 0): ObjectExplorerRow => ({
  id, name: id, kind: 'object', type: parentId ? 'app' : 'system', parentId, childCount,
  hasChildren: childCount > 0, canAcceptChildren: true, appCount: 0, storeCount: 0, componentCount: 0,
  connectionCount: 0, diagramCount: 0, inDiagram: false, breadcrumb: [],
})
const local = (id: string, parentId: string): C4Object => ({
  id, type: 'app', name: id, parentId, position: { x: 0, y: 0 }, size: { width: 1, height: 1 },
  tagAssignments: {}, tagOrder: [], scope: 'internal', status: 'draft', properties: {},
})

/** A cached source that never learns about local edits. */
function frozenSource(pages: Record<string, ObjectExplorerRow[]>) {
  __setModelQueryForTest({
    ...residentModelQuery,
    objectTreePage: async ({ parentId }) => ({
      items: pages[parentId ?? 'root'] ?? [], nextCursor: null, projectionGeneration: 4,
      total: (pages[parentId ?? 'root'] ?? []).length, coverage: 'working-set',
    }),
  })
}

function explore(expanded: string[]) {
  return renderHook(() => useObjectExplorer({
    query: '', filters: {}, diagramId: null, refreshKey: 0, controlledExpandedIds: expanded,
  }))
}

beforeEach(() => {
  useAuthStore.setState({ config: { stage: 'off', devLogin: false }, loading: false })
  useModelStore.setState({ objects: [], groups: [], connections: [], diagrams: [] })
})
afterEach(() => __setModelQueryForTest(null))

describe('object tree: children this tab holds and the source does not', () => {
  it('gives the parent its disclosure as soon as the child exists, without reloading', async () => {
    frozenSource({ root: [row('sys'), row('other')] })
    const { result } = explore([])
    await waitFor(() => expect(result.current.rows).toHaveLength(2))
    act(() => useModelStore.setState({ objects: [local('new-app', 'sys')] }))
    expect(result.current.rows.map((item) => [item.id, item.hasChildren, item.childCount, item.appCount]))
      .toEqual([['sys', true, 1, 1], ['other', false, 0, 0]])
  })

  it('lists the child under the expanded parent, once, beside the cached ones', async () => {
    frozenSource({ root: [row('sys', null, 1)], sys: [row('old-app', 'sys')] })
    useModelStore.setState({ objects: [local('old-app', 'sys'), local('new-app', 'sys')] })
    const { result } = explore(['sys'])
    await waitFor(() => expect(result.current.rows.map((item) => item.id)).toEqual(['sys', 'old-app', 'new-app']))
    expect(result.current.rows.map((item) => item.level)).toEqual([0, 1, 1])
    expect(result.current.rows[0].childCount).toBe(2)
  })

  it('lists a first child even though the cached child page is empty', async () => {
    frozenSource({ root: [row('sys')] })
    const { result } = explore(['sys'])
    await waitFor(() => expect(result.current.rows).toHaveLength(1))
    act(() => useModelStore.setState({ objects: [local('new-app', 'sys')] }))
    await waitFor(() => expect(result.current.rows.map((item) => item.id)).toEqual(['sys', 'new-app']))
    expect(result.current.rows[0]).toMatchObject({ expanded: true, hasChildren: true, childCount: 1 })
  })

  it('opens a child that exists only here, to reach its own children', async () => {
    frozenSource({ root: [row('sys')] })
    useModelStore.setState({ objects: [local('new-app', 'sys'), { ...local('part', 'new-app'), type: 'component' }] })
    const { result } = explore(['sys', 'new-app'])
    await waitFor(() => expect(result.current.rows.map((item) => [item.id, item.level]))
      .toEqual([['sys', 0], ['new-app', 1], ['part', 2]]))
  })

  it('leaves a grouped object to its group, where the source lists it', async () => {
    const group = { ...row('g'), kind: 'group' as const, type: 'group' as const, childCount: 1, hasChildren: true }
    frozenSource({ root: [group, row('sys')], g: [row('x')] })
    useModelStore.setState({
      objects: [local('x', 'sys')],
      groups: [{ id: 'g', name: 'g', objectIds: ['x'] } as never],
    })
    const { result } = explore(['sys', 'g'])
    await waitFor(() => expect(result.current.rows.map((item) => [item.id, item.level]))
      .toEqual([['g', 0], ['x', 1], ['sys', 0]]))
    expect(result.current.rows[2]).toMatchObject({ childCount: 0, hasChildren: false })
  })

  it('shows an object grouped in this tab under its group, though the cached page lacks it', async () => {
    const group = { ...row('g'), kind: 'group' as const, type: 'group' as const }
    frozenSource({ root: [group, row('sys', null, 1)], sys: [row('x', 'sys')] })
    useModelStore.setState({
      objects: [local('x', 'sys')],
      groups: [{ id: 'g', name: 'g', objectIds: ['x'] } as never],
    })
    const { result } = explore(['sys', 'g'])
    await waitFor(() => expect(result.current.rows.map((item) => [item.id, item.level]))
      .toEqual([['g', 0], ['x', 1], ['sys', 0]]))
    expect(result.current.rows[0]).toMatchObject({ hasChildren: true, childCount: 1 })
  })

  it('does not keep at the root an object this tab has put under a parent', async () => {
    frozenSource({ root: [row('sys'), row('x')] })
    useModelStore.setState({ objects: [{ ...local('sys', ''), parentId: undefined, type: 'system' }, local('x', 'sys')] })
    const { result } = explore([])
    await waitFor(() => expect(result.current.rows.map((item) => item.id)).toEqual(['sys']))
  })

  it('shows a moved child under its new parent only', async () => {
    frozenSource({ root: [row('a', null, 1), row('b')], a: [row('x', 'a')] })
    useModelStore.setState({ objects: [local('x', 'b')] })
    const { result } = explore(['a', 'b'])
    await waitFor(() => expect(result.current.rows.map((item) => [item.id, item.level]))
      .toEqual([['a', 0], ['b', 0], ['x', 1]]))
    expect(result.current.rows[0]).toMatchObject({ hasChildren: false, childCount: 0 })
  })

  it('does not ask again and again for the page of a local child that fails', async () => {
    let calls = 0
    __setModelQueryForTest({
      ...residentModelQuery,
      objectTreePage: async ({ parentId }) => {
        if (parentId === 'new-app') { calls += 1; throw new Error('unreachable') }
        return {
          items: parentId ? [] : [row('sys')], nextCursor: null, projectionGeneration: 4, total: 1,
        }
      },
    })
    useModelStore.setState({ objects: [local('new-app', 'sys'), { ...local('part', 'new-app'), type: 'component' }] })
    explore(['sys', 'new-app'])
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(calls).toBeGreaterThan(0)
    expect(calls).toBeLessThanOrEqual(2)
  })

  // An entry is hidden from its old place only when the new place will show it:
  // a row at a stale place is better than a row nowhere.
  const loose = (id: string): C4Object => ({ ...local(id, ''), parentId: undefined, type: 'system' })
  const groupRow = (id: string) => ({
    ...row(id), kind: 'group' as const, type: 'group' as const, childCount: 1, hasChildren: true,
  })
  const ids = (result: { current: { rows: { id: string; level: number }[] } }) =>
    result.current.rows.map((item) => [item.id, item.level])

  it.each([
    ['taken out of its group', [{ id: 'g', name: 'g', objectIds: [] }]],
    ['whose group was deleted', []],
  ])('keeps a parentless object %s', async (_label, groups) => {
    frozenSource({ root: [groupRow('g')], g: [row('x')] })
    useModelStore.setState({ objects: [loose('x')], groups: groups as never })
    const { result } = explore(['g'])
    await waitFor(() => expect(ids(result)).toEqual([['g', 0], ['x', 1]]))
  })

  it('keeps a child moved to the root', async () => {
    frozenSource({ root: [row('sys', null, 1)], sys: [row('x', 'sys')] })
    useModelStore.setState({ objects: [loose('x')] })
    const { result } = explore(['sys'])
    await waitFor(() => expect(ids(result)).toEqual([['sys', 0], ['x', 1]]))
  })

  it('keeps an object grouped into a group the tree does not list yet', async () => {
    frozenSource({ root: [row('x')] })
    useModelStore.setState({ objects: [loose('x')], groups: [{ id: 'new', name: 'new', objectIds: ['x'] } as never] })
    const { result } = explore([])
    await waitFor(() => expect(ids(result)).toEqual([['x', 0]]))
  })

  it('keeps a moved child while the new parent has pages left to load', async () => {
    __setModelQueryForTest({
      ...residentModelQuery,
      objectTreePage: async ({ parentId }) => {
        const pages: Record<string, ObjectExplorerRow[]> = {
          root: [row('a', null, 1), row('b', null, 60)], a: [row('x', 'a')], b: [row('other', 'b')],
        }
        return {
          items: pages[parentId ?? 'root'] ?? [], projectionGeneration: 4, total: 60,
          nextCursor: parentId === 'b' ? 'next' : null,
        }
      },
    })
    useModelStore.setState({ objects: [local('x', 'b')] })
    const { result } = explore(['a', 'b'])
    await waitFor(() => expect(ids(result)).toEqual([['a', 0], ['x', 1], ['b', 0], ['other', 1]]))
  })

  it('gives no disclosure to a local child whose own children are all grouped', async () => {
    frozenSource({ root: [row('sys')] })
    useModelStore.setState({
      objects: [local('new-app', 'sys'), { ...local('part', 'new-app'), type: 'component' }],
      groups: [{ id: 'g', name: 'g', objectIds: ['part'] } as never],
    })
    const { result } = explore(['sys'])
    await waitFor(() => expect(result.current.rows.map((item) => item.id)).toEqual(['sys', 'new-app']))
    expect(result.current.rows[1]).toMatchObject({ hasChildren: false, childCount: 0 })
  })

  it('never counts less than the source already knows', async () => {
    frozenSource({ root: [row('sys', null, 7)] })
    useModelStore.setState({ objects: [local('new-app', 'sys')] })
    const { result } = explore([])
    await waitFor(() => expect(result.current.rows).toHaveLength(1))
    expect(result.current.rows[0].childCount).toBe(7)
  })
})
