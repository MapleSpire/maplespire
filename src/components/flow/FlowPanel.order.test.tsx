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

/** The step order key in the flow panel: steps listed in flow order (order key); a drag
 * writes order keys and never reorders the stored list; a new step appended
 * to a keyed flow gets a key and reads last. */

import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useAutomergeStatus } from '../../stores/automergeStatusStore'
import { useModelStore } from '../../stores/modelStore'
import { useUIStore } from '../../stores/uiStore'
import { orderedFlowSteps } from '../../lib/flows/stepOrder'
import type { Flow } from '../../types'
import { FlowPanel } from './FlowPanel'

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))

const flow = (): Flow => ({
  id: 'f', name: 'Checkout', diagramId: 'd',
  steps: [
    { id: 'second', order: 0, orderKey: 'a1', type: 'information', title: 'Second' },
    { id: 'first', order: 1, orderKey: 'a0', type: 'information', title: 'First' },
    { id: 'third', order: 2, orderKey: 'a2', type: 'information', title: 'Third' },
  ],
})

beforeEach(() => {
  useAutomergeStatus.setState({ projectedWorkspace: 'l1/current' }) // the page has finished opening
  useModelStore.setState({
    diagrams: [{ id: 'd', name: 'D', type: 'container', objectIds: [], connectionIds: [], groupIds: [] } as never],
    currentDiagramId: 'd', flows: [flow()], objects: [], connections: [], groups: [], selectedItems: [],
  })
  useUIStore.setState({ currentFlowId: 'f', currentFlowStepIndex: 0, flowEditMode: true } as never)
})
afterEach(cleanup)

const titlesInDom = () => ['First', 'Second', 'Third']
  .map((title) => ({ title, node: screen.getByDisplayValue(title) }))
  .sort((a, b) => (a.node.compareDocumentPosition(b.node) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1))
  .map((entry) => entry.title)

describe('FlowPanel step order (step order key)', () => {
  it('lists the steps in flow order, not list order', () => {
    render(<FlowPanel />)
    expect(titlesInDom()).toEqual(['First', 'Second', 'Third'])
  })

  it('a drag writes keys only: the stored list keeps its order, the flow reads the dropped order', () => {
    render(<FlowPanel />)
    const handle = (title: string) => screen.getByDisplayValue(title).closest('[draggable]')!
    fireEvent.dragStart(handle('Third'), { dataTransfer: { effectAllowed: '' } })
    fireEvent.dragOver(handle('First'))
    fireEvent.drop(handle('First'))
    const stored = useModelStore.getState().flows[0].steps
    expect(stored.map((s) => s.id)).toEqual(['second', 'first', 'third'])
    expect(orderedFlowSteps(stored).map((s) => s.id)).toEqual(['third', 'first', 'second'])
  })

  it('a step added to a keyed flow is keyed and reads last', () => {
    const id = useModelStore.getState().addFlowStep('f', { type: 'information', title: 'Fourth' } as never)
    const stored = useModelStore.getState().flows[0].steps
    expect(stored.find((s) => s.id === id)?.orderKey).toBeTruthy()
    expect(orderedFlowSteps(stored).at(-1)?.id).toBe(id)
  })

  it('dragging a step DOWN onto another drops it after that step', () => {
    render(<FlowPanel />)
    const handle = (title: string) => screen.getByDisplayValue(title).closest('[draggable]')!
    fireEvent.dragStart(handle('First'), { dataTransfer: { effectAllowed: '' } })
    fireEvent.dragOver(handle('Third'))
    fireEvent.drop(handle('Third'))
    const stored = useModelStore.getState().flows[0].steps
    expect(orderedFlowSteps(stored).map((s) => s.id)).toEqual(['second', 'third', 'first'])
    // Only the dragged step's key changed.
    expect(stored.filter((s) => s.orderKey !== flow().steps.find((f) => f.id === s.id)!.orderKey).map((s) => s.id)).toEqual(['first'])
  })

  it('the first move of a list-ordered flow writes the moved orderKey and the others\' implicitKey only', () => {
    useModelStore.setState({
      flows: [{ ...flow(), steps: flow().steps.map(({ orderKey: _k, ...s }) => s) as Flow['steps'] }],
    })
    // List-ordered second, first, third: moving third first migrates the others.
    useModelStore.getState().moveFlowSteps('f', ['third'], null)
    expect(useModelStore.getState().flows[0].steps.map((s) => [s.id, s.orderKey, s.implicitKey]))
      .toEqual([['second', undefined, 'a0'], ['first', undefined, 'a1'], ['third', 'Zz', undefined]])
  })

  it('a step deleted from a mixed flow leaves the keyless step where it read (pinned first, as implicitKey)', () => {
    useModelStore.setState({
      flows: [{ ...flow(), steps: [...flow().steps, { id: 'old', order: 3, type: 'information', title: 'Old' }] }],
    })
    useModelStore.getState().deleteFlowStep('f', 'third')
    const stored = useModelStore.getState().flows[0].steps
    expect(stored.find((s) => s.id === 'old')?.implicitKey).toBeTruthy()
    expect(stored.find((s) => s.id === 'old')?.orderKey).toBeUndefined()
    expect(orderedFlowSteps(stored).map((s) => s.id)).toEqual(['first', 'second', 'old'])
  })
})
