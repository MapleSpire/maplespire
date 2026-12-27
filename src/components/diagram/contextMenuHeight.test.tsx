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
 * The object menu lists every group of the diagram. Without a height bound the
 * delete rows, which come last, leave the window and cannot be clicked.
 *
 * jsdom has no layout: this pins the structure that bounds the menu. The
 * measured proof is in e2e/boot/context-menu-height.spec.ts.
 */

import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { CanvasContextMenu } from './CanvasView'
import { useModelStore } from '../../stores/modelStore'
import type { C4Object, Diagram, Group } from '../../types'

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (key: string) => key }),
}))

const noop = () => undefined

const object: C4Object = {
  id: 'local', type: 'app', name: 'local', position: { x: 0, y: 0 }, size: { width: 10, height: 10 },
  tagAssignments: {}, tagOrder: [], scope: 'internal', status: 'live', properties: {},
}
const group = (id: string, objectIds: string[] = []): Group => ({
  id, name: id, objectIds, color: '#000000', position: { x: 0, y: 0 },
  size: { width: 100, height: 100 }, tagAssignments: {}, tagOrder: [],
})
const diagram: Diagram = {
  id: 'here', name: 'here', type: 'container', objectIds: ['local'], connectionIds: [], groupIds: [],
}
const groups = [
  group('member', ['local']),
  ...Array.from({ length: 40 }, (_, index) => group(`group-${index}`)),
]

afterEach(cleanup)

describe('the object context menu with many groups', () => {
  beforeEach(() => {
    useModelStore.setState({
      objects: [object], groups, connections: [], diagrams: [diagram], domains: [], flows: [],
      currentDiagramId: 'here', selectedItems: [],
    })
  })

  const renderMenu = () => render(
    <CanvasContextMenu
      x={0} y={0} objectId="local" groups={groups} currentDiagramId="here"
      onClose={noop} onAddToGroup={noop} onRemoveFromGroup={noop}
      onRemoveFromDiagram={noop} onDeleteFromModel={noop} onCopySize={noop} onCopyStyle={noop}
    />,
  )

  it('is no taller than the window and can scroll', () => {
    renderMenu()
    const menu = screen.getByTestId('ctx-object-menu')
    expect(menu.className).toContain('max-h-[calc(100vh-16px)]')
    expect(menu.className).toContain('overflow-y-auto')
  })

  it('scrolls the groups in their own list', () => {
    renderMenu()
    const list = screen.getByTestId('ctx-object-groups')
    expect(list.className).toContain('overflow-y-auto')
    // Both kinds of rows: leaving a group and joining one.
    expect(list.textContent).toContain('member')
    expect(list.textContent).toContain('group-39')
  })

  it('keeps the delete rows outside that list, pinned to the bottom of the menu', () => {
    renderMenu()
    const list = screen.getByTestId('ctx-object-groups')
    const deletes = screen.getByTestId('ctx-object-delete')
    expect(list.contains(deletes)).toBe(false)
    expect(deletes.contains(screen.getByTestId('ctx-object-delete-from-model'))).toBe(true)
    expect(deletes.contains(screen.getByTestId('ctx-object-remove-from-diagram'))).toBe(true)
    expect(deletes.className).toContain('sticky')
    expect(deletes.className).toContain('shrink-0')
  })
})
