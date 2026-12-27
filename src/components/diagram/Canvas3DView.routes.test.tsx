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
 * What the 3D board is FED when only a line's route changed. The route lives on
 * the diagram (`lowerRouting`), so the edit changes neither the connection nor
 * the placements: a board that listens to those alone keeps drawing the old
 * line (architect lens, 2026-12-24).
 */

import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { C4Object, Connection, Diagram } from '../../types'
import { useAutomergeStatus } from '../../stores/automergeStatusStore'
import { useModelStore } from '../../stores/modelStore'
import { useUIStore } from '../../stores/uiStore'
import { currentWorkspaceRef, workspaceRefKey } from '../../lib/automerge/workspace'
import { pendingPlacementIntents } from '../../lib/automerge/placementIntents'

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (key: string) => key }),
}))
vi.mock('./DecorPopover', () => ({ DecorPopover: () => null }))
vi.mock('./CameraControls', () => ({ CameraControls: ({ children }: { children?: unknown }) => children }))
vi.mock('./scenePreferences', () => ({ bindScenePreferences: () => () => undefined }))

const scene = vi.hoisted(() => ({
  callbacks: null as null | Record<string, (...args: unknown[]) => void>,
  setData: [] as unknown[][],
}))
vi.mock('../../canvas3d', () => ({
  Scene3D: class {
    constructor(_canvas: unknown, callbacks: Record<string, (...args: unknown[]) => void>) {
      scene.callbacks = callbacks
      const answers: Record<string, (...args: never[]) => unknown> = {
        batch: (run: () => void) => run(),
        whenCompiled: () => Promise.resolve(),
        setData: (...args: unknown[]) => { scene.setData.push(args) },
      }
      return new Proxy(this, {
        get: (_target, property) => (typeof property === 'string' && property !== 'then'
          ? (answers[property] ?? (() => undefined))
          : undefined),
      })
    }
  },
}))

class NoopObserver { observe() {} unobserve() {} disconnect() {} }
globalThis.ResizeObserver ??= NoopObserver as unknown as typeof ResizeObserver

const { Canvas3DView } = await import('./Canvas3DView')

const obj = (id: string, x = 0): C4Object => ({
  id, name: id, type: 'container', scope: 'internal', position: { x, y: 0 }, size: { width: 160, height: 90 },
} as unknown as C4Object)
const placed = (x: number) => ({ position: { x, y: 0 }, size: { width: 160, height: 90 } })
const store = () => useModelStore.getState()
const fed = () => (scene.setData.at(-1)?.[1] as Connection[] | undefined)?.find((c) => c.id === 'c')

beforeEach(() => {
  scene.callbacks = null
  scene.setData.length = 0
  useAutomergeStatus.setState({ status: 'ready', ready: true, visualReady: true, editReady: true, error: null })
  useUIStore.setState({ canvasViewMode: '3d' })
  useModelStore.setState({
    objects: [obj('A'), obj('B', 400)],
    connections: [{ id: 'c', fromId: 'A', toId: 'B', type: 'solid', kind: 'direct' }],
    groups: [],
    // Already arranged in 3D: the first 3D edit forks, which would hide the defect.
    diagrams: [{
      id: 'd', name: 'd', type: 'context', objectIds: ['A', 'B'], connectionIds: ['c'], groupIds: [],
      layouts: { A: placed(0), B: placed(400) }, layouts3d: { A: placed(0), B: placed(400) },
    } as unknown as Diagram],
    currentDiagramId: 'd',
    selectedItems: [],
  })
})
afterEach(() => {
  cleanup()
  pendingPlacementIntents.clearWorkspace(workspaceRefKey(currentWorkspaceRef()))
  useUIStore.setState({ canvasViewMode: '2d' })
})

async function openBoard(): Promise<void> {
  render(<Canvas3DView />)
  await waitFor(() => expect(fed()).toBeDefined())
  // `ready` is what lets later changes through.
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)) })
}

describe('Canvas3DView draws a route edited on the diagram', () => {
  it('bends dragged on the board', async () => {
    await openBoard()
    act(() => { scene.callbacks!.onConnectionWaypointsChange('c', [{ x: 200, y: 150 }]) })
    expect(store().connections[0].waypoints3d).toBeUndefined()
    expect(fed()!.waypoints).toEqual([{ x: 200, y: 150 }])
  })

  it('a label dragged on the board', async () => {
    await openBoard()
    act(() => { scene.callbacks!.onConnectionLabelMove('c', 0.8, 9) })
    expect(fed()).toMatchObject({ labelPosition: 0.8, labelOffset: 9 })
  })

  // A colleague's Align merged with a 3D bend made offline leaves the bend and
  // no `layouts3d`: without the button the line could never follow 2D again.
  it('offers "Align 3D with 2D" while any line has a route of its own on the board', async () => {
    const [diagram] = store().diagrams
    const { layouts3d: _flat, ...mirrored } = diagram
    useModelStore.setState({ diagrams: [{ ...mirrored, lowerRouting: { c: { shape: 'straight' } } }] })
    await openBoard()
    expect(screen.queryByTestId('camera-align-2d')).toBeNull()
    act(() => { useModelStore.setState({ diagrams: [{ ...mirrored, lowerRouting: { c: { waypoints3d: [{ x: 1, y: 1 }] } } }] }) })
    expect(screen.queryByTestId('camera-align-2d')).not.toBeNull()
  })

  it('a shape chosen in the side panel', async () => {
    await openBoard()
    act(() => { store().updateConnection('c', { shape: 'straight' }) })
    expect(fed()!.shape).toBe('straight')
  })
})
