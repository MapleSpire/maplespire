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
 * A bridge whose boot ENDED in `error` must not render the hourglass.
 *
 * Neither `markVisualReady()` nor `markEditReady()` is ever called on a dead
 * boot, so an `isLoading` of `!visualReady` alone would spin forever, with the
 * only other trace a bottom-bar sync badge whose label is `sr-only` in compact
 * mode. The failed boot must instead show a visible error with a way to
 * reload.
 */

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { primeActiveWorkspaceRef } from '../../lib/automerge/workspace'
import { useModelStore } from '../../stores/modelStore'
import { useAutomergeStatus } from '../../stores/automergeStatusStore'
import { useUIStore } from '../../stores/uiStore'

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (key: string) => key }),
}))

const reloadWorkspace = vi.fn(async () => undefined)
vi.mock('../../lib/automerge/switchWorkspace', () => ({
  reloadWorkspace: (...args: unknown[]) => reloadWorkspace(...(args as [])),
  switchWorkspace: vi.fn(async () => undefined),
}))

// jsdom has no 2D context, so the real engine's render loop dereferences null
// on the FIRST animation frame. Only the third case below ever paints, and
// what it asserts is the ABSENCE of the failure panel — the engine's drawing
// is not the subject. Stubbed to the surface CanvasView actually calls.
// Rendered unconditionally by CanvasView, so its render count is CanvasView's.
const overlayRenders = { count: 0 }
vi.mock('./Canvas3DView', () => ({ Canvas3DView: () => <div data-testid="board-3d" /> }))
vi.mock('../presence/RemoteCursorOverlay', () => ({
  RemoteCursorOverlay: () => {
    overlayRenders.count += 1
    return null
  },
}))

const engineSetZoom = vi.fn()
const engineZoomToFit = vi.fn()
let engineViewport = { x: 0, y: 0, scale: 1 }
const engineConstructed = { count: 0 }

vi.mock('../../canvas/engine/CanvasEngine', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../canvas/engine/CanvasEngine')>()),
  CanvasEngine: class {
    constructor() {
      engineConstructed.count += 1
      // A proxy rather than 30 hand-written stubs: the surface CanvasView pokes
      // is broad and unrelated to what these tests assert, and a list of names
      // would rot into a maintenance tax on an unrelated file.
      const answers: Record<string, () => unknown> = {
        getZoom: () => 1,
        setZoom: (...args: unknown[]) => engineSetZoom(...args),
        zoomToFit: (...args: unknown[]) => engineZoomToFit(...args),
        getViewport: () => engineViewport,
        screenToWorld: () => ({ x: 0, y: 0 }),
        worldToScreen: () => ({ x: 0, y: 0 }),
        computeConnectionAnchors: () => [],
        getConnectionLabelBounds: () => null,
        getGroupBoundsById: () => null,
        getObjectSizeById: () => null,
      }
      return new Proxy(this, {
        get: (_target, property) => (typeof property === 'string'
          ? (answers[property] ?? (() => undefined))
          : undefined),
      })
    }
  },
}))

// jsdom ships neither observer; CanvasView's fit effects register both.
class NoopObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}
globalThis.ResizeObserver ??= NoopObserver as unknown as typeof ResizeObserver
globalThis.IntersectionObserver ??= NoopObserver as unknown as typeof IntersectionObserver

// The server's answer about one object, and what the bridge does with it: into
// the window. No bridge runs here.
const askedObject = vi.fn()
vi.mock('../../lib/modelQuery', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/modelQuery')>()
  return {
    ...actual,
    getModelQuery: () => new Proxy(actual.getModelQuery(), {
      get: (target, property) => (property === 'object' ? askedObject : Reflect.get(target, property)),
    }),
  }
})
vi.mock('../../lib/automerge/bridge', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/automerge/bridge')>()),
  seedObjectForEdit: (object: never) => useModelStore.setState((s) => ({ objects: [...s.objects, object] })),
}))

const { CanvasView } = await import('./CanvasView')

afterEach(cleanup)

beforeEach(() => {
  reloadWorkspace.mockClear()
  useAutomergeStatus.setState({
    status: 'connecting', ready: false, visualReady: false, editReady: false, error: null, errorCause: null,
  })
})

describe('CanvasView boot failure', () => {
  it('replaces the hourglass with a NAMED failure and a retry action', () => {
    useAutomergeStatus.setState({
      status: 'error',
      error: 'Document 266givMq57uDfyGcC6q6PWMiWzsB is unavailable after 3 attempt(s)',
    })

    render(<CanvasView />)

    // Never the hourglass. This is the assertion the pre-fix `isLoading =
    // !visualReady` cannot satisfy.
    expect(screen.queryByText('common.loading')).toBeNull()
    const panel = screen.getByTestId('canvas-boot-error')
    expect(panel).not.toBeNull()
    // NAMED: the document id the bridge failed on is on screen, so a user can
    // say WHAT failed and an operator can grep for it.
    expect(panel.textContent).toContain('266givMq57uDfyGcC6q6PWMiWzsB')

    fireEvent.click(screen.getByTestId('canvas-boot-error-retry'))
    expect(reloadWorkspace).toHaveBeenCalledTimes(1)
  })

  it('the diagram-definition fixes (B): an unreachable server is said as such, not as "still syncing"', () => {
    useAutomergeStatus.setState({
      status: 'error',
      error: 'The server could not be reached for the workspace root (Failed to fetch)',
      errorCause: 'server-unreachable',
    })
    render(<CanvasView />)
    const panel = screen.getByTestId('canvas-boot-error')
    expect(panel.getAttribute('data-cause')).toBe('server-unreachable')
    expect(panel.textContent).toContain('canvasViewChrome.bootFailed.unreachableBody')
    expect(panel.textContent).not.toContain('canvasViewChrome.bootFailed.body')
    cleanup()

    // Any other failure keeps the general text, and no cause.
    useAutomergeStatus.setState({ status: 'error', error: 'Document x is unavailable after 3 attempt(s)', errorCause: null })
    render(<CanvasView />)
    const other = screen.getByTestId('canvas-boot-error')
    expect(other.getAttribute('data-cause')).toBeNull()
    expect(other.textContent).toContain('canvasViewChrome.bootFailed.body')
    expect(other.textContent).not.toContain('unreachableBody')
  })

  it('still shows the hourglass while the boot is merely IN FLIGHT', () => {
    // The complement, and the mutant it kills: turning every not-visual-ready
    // render into a failure panel would replace the ordinary loading state on
    // every boot of every workspace.
    useAutomergeStatus.setState({ status: 'connecting', error: null })

    render(<CanvasView />)

    expect(screen.queryByTestId('canvas-boot-error')).toBeNull()
    expect(screen.queryByText('common.loading')).not.toBeNull()
  })

  it('never covers a canvas that is already painting', () => {
    // A LATER error — a connection drop mid-session — must not blank the
    // editor. The failure panel is a boot state, not an error banner: it is
    // reachable only while the first frame has never been produced. Kills the
    // `status === 'error'` mutant that drops the `!visualReady` conjunct.
    useAutomergeStatus.setState({ status: 'error', visualReady: true, error: 'socket closed' })

    render(<CanvasView />)

    expect(screen.queryByTestId('canvas-boot-error')).toBeNull()
  })
})

describe('CanvasView while the places of the shapes are missing', () => {
  it('says so, over the 2D canvas even in 3D, until the places are here', () => {
    useUIStore.setState({ canvasViewMode: '3d' })
    useAutomergeStatus.setState({ status: 'ready', visualReady: true, placesPending: true })
    render(<CanvasView />)
    expect(screen.getByTestId('places-pending').textContent).toContain('canvasViewChrome.placesPending.title')
    expect(screen.getByTestId('canvas-2d').className).not.toContain('invisible')
    // The board would frame its camera on the pile, and keep it there.
    expect(screen.queryByTestId('board-3d')).toBeNull()

    act(() => useAutomergeStatus.getState().markEditReady())
    expect(screen.queryByTestId('places-pending')).toBeNull()
    expect(screen.getByTestId('board-3d')).not.toBeNull()
    act(() => useUIStore.setState({ canvasViewMode: '2d' }))
  })
})

describe('CanvasView zoom', () => {
  it('does not re-render the whole view per zoom change, yet the readout and the engine follow it', () => {
    // The engine reports its zoom on every wheel tick. Subscribing CanvasView to
    // it re-rendered the whole editor per tick — measured at half of the
    // non-paint main-thread time of a wheel zoom in a production build
    // (CDP ScriptDuration over 60 wheel ticks). Only the readout may re-render now.
    useAutomergeStatus.setState({ status: 'ready', visualReady: true, editReady: true, error: null })
    render(<CanvasView />)
    const rendersBefore = overlayRenders.count
    engineSetZoom.mockClear()

    act(() => {
      for (const zoom of [0.5, 0.6, 0.7, 0.75]) useUIStore.getState().setZoom(zoom)
    })

    expect(overlayRenders.count).toBe(rendersBefore)
    expect(screen.getByTestId('canvas-zoom-fit').textContent).toBe('75%')
    expect(engineSetZoom).toHaveBeenLastCalledWith(0.75)
  })
})

// The object dragged from the left panel is not in the window, so the
// drop asks the server for it. The user can leave the diagram meanwhile.
describe('CanvasView drop of an object the window does not hold', () => {
  const place = { x: 5, y: 5 }
  let answer: () => Promise<void>

  beforeEach(() => {
    const diagram = (id: string) => ({ id, name: id, type: 'context', objectIds: [], connectionIds: [], groupIds: [], layouts: {} })
    useModelStore.setState({
      objects: [], groups: [], connections: [], diagrams: [diagram('A'), diagram('B')] as never,
      currentDiagramId: 'A', selectedItems: [], workspaceReadOnly: false,
    })
    primeActiveWorkspaceRef({ landscapeId: 'default', versionId: 'current' })
    useUIStore.setState({ currentView: 'diagram' })
    useAutomergeStatus.setState({ status: 'ready', visualReady: true, editReady: true, error: null })
    let resolve: (value: unknown) => void = () => {}
    askedObject.mockReset().mockImplementation(() => new Promise((done) => { resolve = done }))
    answer = async () => act(async () => {
      resolve({ id: 'far', type: 'system', name: 'far', position: place, size: { width: 100, height: 50 }, tagAssignments: {}, tagOrder: [], properties: {} })
      await new Promise((done) => setTimeout(done, 0))
    })
  })

  function drop(): void {
    const { getByTestId } = render(<CanvasView />)
    fireEvent.drop(getByTestId('canvas-2d'), {
      dataTransfer: { getData: () => JSON.stringify({ type: 'existing', id: 'far' }) },
    })
  }
  const drawn = () => Object.fromEntries(useModelStore.getState().diagrams.map((d) => [d.id, d.objectIds]))
  const placed = () => useModelStore.getState().diagrams.map((d) => d.layouts?.far?.position)

  it('lands on the diagram it was dropped on', async () => {
    drop()
    await answer()
    expect(drawn()).toEqual({ A: ['far'], B: [] })
    // Centred under the pointer, at the origin here.
    expect(placed()).toEqual([{ x: -50, y: -25 }, undefined])
    expect(useModelStore.getState().selectedItems).toEqual([{ id: 'far', type: 'object' }])
  })

  it.each([
    ['another diagram is open', () => useModelStore.setState({ currentDiagramId: 'B' })],
    ['another page is open', () => useUIStore.setState({ currentView: 'model-objects' })],
    ['the same diagram is opening again', () => useAutomergeStatus.setState({ editReady: false })],
    ['the diagram is locked', () => useModelStore.setState((s) => ({ diagrams: s.diagrams.map((d) => ({ ...d, readonly: true })) }))],
    // Versions of a landscape share their diagrams' ids.
    ['another version is open', () => primeActiveWorkspaceRef({ landscapeId: 'default', versionId: 'other' })],
    ['the workspace is read-only', () => useModelStore.setState({ workspaceReadOnly: true })],
  ] as const)('adds, moves and selects nothing when %s before the server answers', async (_what, leave) => {
    drop()
    act(() => { leave() })
    await answer()
    expect(drawn()).toEqual({ A: [], B: [] })
    expect(placed()).toEqual([undefined, undefined])
    expect(useModelStore.getState().objects, 'nor brought into the window').toEqual([])
    expect(useModelStore.getState().selectedItems).toEqual([])
  })
})

describe('CanvasView side panels', () => {
  it('keeps the engine and the user\'s view when a side panel is toggled', () => {
    // Measured in the app: collapsing the left panel built a NEW engine and
    // re-fitted it, so a view zoomed to 80% came back at 12%. The panels overlay
    // the canvas; toggling one must not touch the viewport.
    const intersectionObserver = globalThis.IntersectionObserver
    // A real observer reports the current intersection as soon as it observes.
    globalThis.IntersectionObserver = class {
      private readonly callback: IntersectionObserverCallback
      constructor(callback: IntersectionObserverCallback) { this.callback = callback }
      observe(target: Element) {
        this.callback([{ isIntersecting: true, target } as IntersectionObserverEntry], this as unknown as IntersectionObserver)
      }
      unobserve() {}
      disconnect() {}
    } as unknown as typeof IntersectionObserver
    const width = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(1200)
    const height = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(800)
    // Fits run in a rAF; run it inline so a stray fit is seen by the assertion.
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { callback(0); return 0 })
    try {
      useAutomergeStatus.setState({ status: 'ready', visualReady: true, editReady: true, error: null })
      render(<CanvasView />)
      // An explicit fit request (Auto-layout) arms the on-demand fit effect: it
      // must answer the request once, not every later panel toggle.
      act(() => useUIStore.getState().requestFit())
      expect(engineZoomToFit).toHaveBeenCalled()
      // The better layout Auto-layout may find later is fitted too, unless the user
      // has moved the view since.
      engineZoomToFit.mockClear()
      act(() => useUIStore.getState().requestFit({ keepMovedView: true }))
      expect(engineZoomToFit).toHaveBeenCalledOnce()
      engineViewport = { x: 30, y: 0, scale: 1 }
      act(() => useUIStore.getState().requestFit({ keepMovedView: true }))
      expect(engineZoomToFit).toHaveBeenCalledOnce()
      act(() => useUIStore.getState().requestFit())
      expect(engineZoomToFit).toHaveBeenCalledTimes(2)
      const constructed = engineConstructed.count
      engineZoomToFit.mockClear()

      act(() => {
        useUIStore.getState().toggleLeftSidebar()
        useUIStore.getState().setRightSidebarOpen(false)
      })
      act(() => {
        useUIStore.getState().toggleLeftSidebar()
        useUIStore.getState().setRightSidebarOpen(true)
      })

      expect(engineConstructed.count).toBe(constructed)
      expect(engineZoomToFit).not.toHaveBeenCalled()
    } finally {
      width.mockRestore()
      height.mockRestore()
      vi.unstubAllGlobals()
      globalThis.IntersectionObserver = intersectionObserver
    }
  })
})
