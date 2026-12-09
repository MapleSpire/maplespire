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
 * the durability-journal namespace fix (QA lens, M20): a placement recorded by the canvas is
 * journaled in the namespace the session is BOUND to — for a `current` ref,
 * the concrete version it resolved to — never under the text of the ref.
 * Under the ref's text it would sit where no deep link of that version
 * reads it; and since the round-3 guard (`isStaleDurabilityStore`) such a
 * write is dropped, so the placement would not be journaled at all.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { C4Object, Diagram } from '../types'
import { useModelStore } from './modelStore'
import { useUIStore } from './uiStore'
import { createMemoryKvStore, workspaceKvStore, __setWorkspaceKvBaseForTest } from '../lib/modelQuery/kvStore'
import { __resetDurabilityNamespacesForTest, bindAliasDurabilityNamespace } from '../lib/automerge/durabilityNamespace'
import { entityIntentTabId } from '../lib/automerge/entityIntents'
import { PLACEMENT_INTENT_JOURNAL_LAYOUT, pendingPlacementIntents } from '../lib/automerge/placementIntents'
import { currentWorkspaceRef, setActiveWorkspaceRef, workspaceRefKey, type WorkspaceRef } from '../lib/automerge/workspace'

const MENU: WorkspaceRef = { landscapeId: 'L', versionId: 'current' }
let before: WorkspaceRef

function object(id: string, x: number): C4Object {
  return {
    id, type: 'app', name: id, position: { x, y: 0 }, size: { width: 160, height: 90 },
    tagAssignments: {}, tagOrder: [], scope: 'internal', status: 'live', properties: {},
  } as C4Object
}

beforeEach(() => {
  before = currentWorkspaceRef()
  // The placement journal is written only where IndexedDB exists; the KV
  // base below is in memory, so the stub is never called.
  vi.stubGlobal('indexedDB', {})
  __setWorkspaceKvBaseForTest(createMemoryKvStore())
  setActiveWorkspaceRef(MENU)
  pendingPlacementIntents.clearWorkspace(workspaceRefKey(MENU))
  useUIStore.setState({ canvasViewMode: '2d' })
  useModelStore.setState({
    objects: [object('A', 0)], connections: [], groups: [],
    diagrams: [{
      id: 'd1', name: 'Diagram', type: 'container', objectIds: ['A'], connectionIds: [], groupIds: [],
      layouts: { A: { position: { x: 0, y: 0 }, size: { width: 160, height: 90 } } },
    } as Diagram],
    currentDiagramId: 'd1', selectedItems: [],
  })
})

afterEach(() => {
  pendingPlacementIntents.clearWorkspace(workspaceRefKey(MENU))
  __resetDurabilityNamespacesForTest()
  __setWorkspaceKvBaseForTest(null)
  setActiveWorkspaceRef(before)
  vi.unstubAllGlobals()
})

describe('placement journal namespace', () => {
  it('a `current` session bound to V1 journals a canvas placement under L/V1, not under L/current', async () => {
    bindAliasDurabilityNamespace(MENU, 'L/V1')
    useModelStore.getState().updatePlacementsBatch({ objects: [{ id: 'A', position: { x: 35, y: 45 } }] })
    const key = PLACEMENT_INTENT_JOURNAL_LAYOUT.keyOfTab(entityIntentTabId)
    await vi.waitFor(async () => expect(
      await workspaceKvStore('L/V1').get<unknown[]>(key),
      'the placement was not journaled in the bound namespace',
    ).toEqual([expect.objectContaining({ diagramId: 'd1', workspaceKey: 'L/current' })]), { timeout: 2_000 })
    expect(await workspaceKvStore('L/current').get(key)).toBeUndefined()
  })
})
