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

import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useModelStore } from './modelStore'
import { pendingPlacementIntents } from '../lib/automerge/placementIntents'
import { currentWorkspaceRef, workspaceRefKey } from '../lib/automerge/workspace'

// QA lens, 2026-12-25: what the journal owes of a route the store dropped, on
// disk and for the diagrams the store holds no route for.
const disk = vi.hoisted(() => new Map<string, unknown>())
vi.mock('../lib/modelQuery/kvStore', () => ({
  workspaceKvStore: (namespace: string) => ({
    namespace,
    get: async (key: string) => disk.get(key),
    set: async (key: string, value: unknown) => { disk.set(key, value) },
    del: async (key: string) => { disk.delete(key) },
    update: async (key: string, fn: (value: unknown) => unknown) => { disk.set(key, fn(disk.get(key))) },
  }),
}))

const state = () => useModelStore.getState()
const workspace = () => workspaceRefKey(currentWorkspaceRef())
const owed = (id: string) => (pendingPlacementIntents.snapshot(workspace(), id)?.lowerRoutes ?? []).map(({ pair }) => pair)
const onDisk = () => JSON.stringify([...disk.values()])

beforeEach(() => {
  disk.clear()
  pendingPlacementIntents.clearWorkspace(workspace())
  const shape = (id: string) => ({
    id, type: 'app', name: id, position: { x: 0, y: 0 }, size: { width: 160, height: 90 },
    tagAssignments: {}, tagOrder: [], scope: 'internal', status: 'live', properties: {},
  })
  const diagram = (id: string) => ({ id, name: id, type: 'context', objectIds: ['A', 'B'], connectionIds: ['c'], groupIds: [] })
  useModelStore.setState({
    objects: [shape('A'), shape('B')], connections: [{ id: 'c', fromId: 'A', toId: 'B', type: 'solid', kind: 'direct' }],
    groups: [], diagrams: [diagram('d1'), diagram('d2')], domains: [], currentDiagramId: 'd1', selectedItems: [],
  } as never)
})
afterEach(() => {
  vi.unstubAllGlobals()
  pendingPlacementIntents.clearWorkspace(workspace())
})

it('the journal on disk forgets the route of a deleted line, or the next start would owe it again', async () => {
  vi.stubGlobal('indexedDB', {})
  state().updateConnection('c', { waypoints: [{ x: 5, y: 5 }] })
  await vi.waitFor(() => expect(onDisk()).toContain('"id":"c"'))
  state().deleteConnection('c')
  expect(owed('d1')).toEqual([])
  await vi.waitFor(() => expect(onDisk()).not.toContain('"id":"c"'))
})

it('a route owed to a diagram the store holds none for stays owed: no undo could give it back', () => {
  pendingPlacementIntents.record(workspace(), 'd2', '2d', { lowerRoutes: [{ pair: 'c', routing: { fromAnchor: 3 } }] })
  state().updateConnection('c', { waypoints: [{ x: 5, y: 5 }] })
  expect([owed('d1'), owed('d2')]).toEqual([['c'], ['c']])
  state().deleteConnection('c')
  expect([owed('d1'), owed('d2')]).toEqual([[], ['c']])
})
