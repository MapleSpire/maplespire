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
 * The DOM wiring of the canvas commands: which key and clipboard events the
 * canvas takes, and which it must leave to a text field, a read-only canvas or
 * another page.
 */

import { cleanup, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useCanvasCommands } from './useCanvasCommands'
import { copySelection, resetCanvasClipboard } from './canvasCommands'
import { undoHistory } from '../../lib/history/undoHistory'
import { useModelStore } from '../../stores/modelStore'
import { useUIStore } from '../../stores/uiStore'
import { useAutomergeStatus } from '../../stores/automergeStatusStore'
import type { C4Object, Diagram } from '../../types'

const object = (id: string, x: number): C4Object => ({
  id, type: 'app', name: id, position: { x, y: 0 }, size: { width: 100, height: 50 },
  tagAssignments: {}, tagOrder: [], scope: 'internal', status: 'live', properties: {},
}) as C4Object

let field: HTMLInputElement

beforeEach(() => {
  resetCanvasClipboard()
  useAutomergeStatus.setState({ editReady: true })
  useUIStore.setState({ canvasViewMode: '2d', currentView: 'diagram' })
  useModelStore.setState({
    objects: [object('A', 0)],
    connections: [],
    groups: [],
    tags: [],
    diagrams: [{ id: 'd1', name: 'one', type: 'context', objectIds: ['A'], connectionIds: [], groupIds: [], layouts: {} } as unknown as Diagram],
    currentDiagramId: 'd1',
    selectedItems: [{ id: 'A', type: 'object' }],
    workspaceReadOnly: false,
  })
  undoHistory.clear()
  field = document.createElement('input')
  document.body.appendChild(field)
})

afterEach(() => {
  cleanup()
  field.remove()
  vi.restoreAllMocks()
})

function mount(over: { isReadonly?: boolean; disabled?: boolean; editingInline?: boolean } = {}) {
  return renderHook(() => useCanvasCommands({
    engineRef: { current: null },
    canvasRef: { current: null },
    isReadonly: over.isReadonly ?? false,
    disabled: over.disabled ?? false,
    editingInline: over.editingInline ?? false,
  }))
}

function pressUndo(target: EventTarget, mac: boolean): KeyboardEvent {
  const event = new KeyboardEvent('keydown', { key: 'z', ctrlKey: !mac, metaKey: mac, bubbles: true, cancelable: true })
  target.dispatchEvent(event)
  return event
}

describe('busyOnCanvas, which a finished Auto-layout waits for', () => {
  it('is true while the pointer is down, while a title is edited in place, and not after', () => {
    const { unmount } = mount()
    expect(undoHistory.busyOnCanvas()).toBe(false)
    document.dispatchEvent(new Event('pointerdown'))
    expect(undoHistory.busyOnCanvas()).toBe(true)
    window.dispatchEvent(new Event('pointerup'))
    expect(undoHistory.busyOnCanvas()).toBe(false)
    unmount()
    const editing = mount({ editingInline: true })
    expect(undoHistory.busyOnCanvas()).toBe(true)
    editing.unmount()
    expect(undoHistory.busyOnCanvas()).toBe(false)
  })
})

describe('keyboard', () => {
  it('Ctrl/⌘+Z on the page undoes; the same keys typed in a text field are the field\'s own', () => {
    const undo = vi.spyOn(undoHistory, 'undo').mockReturnValue(true)
    const { result } = mount()

    const inField = pressUndo(field, result.current.mac)
    expect(undo).not.toHaveBeenCalled()
    expect(inField.defaultPrevented).toBe(false)

    const onPage = pressUndo(document.body, result.current.mac)
    expect(undo).toHaveBeenCalledTimes(1)
    expect(onPage.defaultPrevented).toBe(true)
  })

  it('does nothing on a read-only canvas or outside the diagram view', () => {
    const undo = vi.spyOn(undoHistory, 'undo').mockReturnValue(true)
    const readonly = mount({ isReadonly: true })
    pressUndo(document.body, readonly.result.current.mac)
    readonly.unmount()
    expect(undo).not.toHaveBeenCalled()

    useUIStore.setState({ currentView: 'model-objects' })
    const elsewhere = mount()
    pressUndo(document.body, elsewhere.result.current.mac)
    expect(undo).not.toHaveBeenCalled()
  })
})

describe('clipboard events', () => {
  function pasteEvent(target: EventTarget, data: Record<string, string>): Event {
    const event = new Event('paste', { bubbles: true, cancelable: true })
    Object.defineProperty(event, 'clipboardData', { value: { getData: (type: string) => data[type] ?? '' } })
    target.dispatchEvent(event)
    return event
  }

  it('a paste into a text field is the field\'s, even when the clipboard holds canvas shapes', async () => {
    const encoded = copySelection()!
    mount()
    const data = { 'text/html': encoded.html, 'text/plain': encoded.text }

    const inField = pasteEvent(field, data)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(inField.defaultPrevented).toBe(false)
    expect(useModelStore.getState().objects).toHaveLength(1)

    // Control: the same event on the page pastes a copy.
    const onPage = pasteEvent(document.body, data)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(onPage.defaultPrevented).toBe(true)
    expect(useModelStore.getState().objects).toHaveLength(2)
  })
})

// The menu's Paste reads the system clipboard, which can wait for the
// user's permission. The user can open another diagram meanwhile.
describe('a paste from the menu', () => {
  let give: () => Promise<void>
  beforeEach(() => {
    const { html } = copySelection()!
    // Copied in another tab: this one remembers nothing.
    resetCanvasClipboard()
    useModelStore.setState((s) => ({ diagrams: [...s.diagrams, { ...s.diagrams[0], id: 'd2', objectIds: [] }] }))
    let resolve: (items: unknown) => void = () => {}
    const read = () => new Promise((done) => { resolve = done })
    Object.defineProperty(navigator, 'clipboard', { value: { read }, configurable: true })
    give = async () => {
      resolve([{ types: ['text/html'], getType: async () => ({ text: async () => html }) }])
    }
  })
  afterEach(() => { delete (navigator as { clipboard?: unknown }).clipboard })
  const count = () => useModelStore.getState().objects.length

  it.each(['paste', 'pasteAsCopy'] as const)('%s lands on the diagram it was asked on', async (command) => {
    const { result } = mount()
    const done = result.current.run(command)
    await give()
    expect(await done).toBe(true)
    expect(count()).toBe(2)
    expect(useModelStore.getState().diagrams.map((d) => d.objectIds.length)).toEqual([2, 0])
  })

  it.each([
    ['another diagram is open', () => useModelStore.setState({ currentDiagramId: 'd2' })],
    ['another page is open', () => useUIStore.setState({ currentView: 'model-objects' })],
    ['the same diagram is opening again', () => useAutomergeStatus.setState({ editReady: false })],
  ] as const)('pastes nothing when %s before the clipboard is read', async (_what, leave) => {
    for (const command of ['paste', 'pasteAsCopy'] as const) {
      const { result } = mount()
      const done = result.current.run(command)
      leave()
      await give()
      expect(await done).toBe(false)
      expect(count()).toBe(1)
      useModelStore.setState({ currentDiagramId: 'd1' })
      useUIStore.setState({ currentView: 'diagram' })
      useAutomergeStatus.setState({ editReady: true })
    }
  })
})

// Ctrl+V with shapes the window does not hold asks the server for them first.
it('Ctrl+V pastes nothing when another diagram is open before the shapes come', async () => {
  const { html } = copySelection()!
  useModelStore.setState((s) => ({ objects: [], diagrams: [{ ...s.diagrams[0], objectIds: [] }, { ...s.diagrams[0], id: 'd2', objectIds: [] }], selectedItems: [] }))
  let give: () => void = () => {}
  const { getModelQuery } = await import('../../lib/modelQuery')
  const asked = vi.spyOn(getModelQuery(), 'object').mockImplementation(() => new Promise((done) => { give = () => done(undefined) }))
  const seedAndGive = () => { useModelStore.setState({ objects: [object('A', 0)] }); give() }
  const drawn = () => useModelStore.getState().diagrams.map((d) => d.objectIds.length)
  for (const [leave, want] of [[true, [0, 0]], [false, [1, 0]]] as const) {
    asked.mockClear()
    useModelStore.setState({ objects: [], currentDiagramId: 'd1' })
    mount()
    const event = new Event('paste', { bubbles: true, cancelable: true })
    Object.defineProperty(event, 'clipboardData', { value: { getData: (type: string) => (type === 'text/html' ? html : '') } })
    document.body.dispatchEvent(event)
    expect(asked, 'void-run guard: the server is asked').toHaveBeenCalled()
    if (leave) useModelStore.setState({ currentDiagramId: 'd2' })
    seedAndGive()
    await new Promise((done) => setTimeout(done, 0))
    expect(drawn()).toEqual(want)
    cleanup()
  }
})

describe('gesture boundaries', () => {
  it('pointerdown seals the open entry and marks the pointer held until pointerup', () => {
    const seal = vi.spyOn(undoHistory, 'seal')
    mount()
    document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }))
    expect(seal).toHaveBeenCalled()
    expect(undoHistory.pointerHeld).toBe(true)
    window.dispatchEvent(new Event('pointerup'))
    expect(undoHistory.pointerHeld).toBe(false)
  })
})
