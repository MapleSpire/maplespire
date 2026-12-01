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
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { createRef } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { CanvasEngine } from '../canvas/engine/CanvasEngine'
import type { Flow } from '../types'
import { ViewerFlowPanel } from './ViewerFlowPanel'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => ({
      'viewerFlow.selectFlow': 'Choose a flow',
      'viewerFlow.playFlow': 'Play flow',
    } as Record<string, string>)[key] ?? key,
  }),
}))

afterEach(cleanup)

describe('ViewerFlowPanel', () => {
  it('always exposes the flow selector and switches between every shared flow', () => {
    const flows: Flow[] = [
      { id: 'flow-1', name: 'Checkout', diagramId: 'diagram-1', steps: [] },
      { id: 'flow-2', name: 'Refund', diagramId: 'diagram-1', steps: [] },
    ]
    const engine = {
      setFlowEditMode: vi.fn(),
      setFlowState: vi.fn(),
    } as unknown as CanvasEngine
    const engineRef = createRef<CanvasEngine>()
    engineRef.current = engine

    render(<ViewerFlowPanel flows={flows} engineRef={engineRef} insets={{}} />)

    const selector = screen.getByRole('combobox', { name: 'Choose a flow' }) as HTMLSelectElement
    expect(selector.value).toBe('flow-1')
    expect([...selector.options].map((option) => option.text)).toEqual(['Checkout', 'Refund'])

    fireEvent.change(selector, { target: { value: 'flow-2' } })
    expect(selector.value).toBe('flow-2')
    expect(engine.setFlowState).toHaveBeenLastCalledWith(null, 0)
  })

  it('keeps the selector visible when the diagram currently has one flow', () => {
    const engineRef = createRef<CanvasEngine>()
    engineRef.current = null
    render(
      <ViewerFlowPanel
        flows={[{ id: 'flow-1', name: 'Checkout', diagramId: 'diagram-1', steps: [] }]}
        engineRef={engineRef}
        insets={{}}
      />,
    )

    expect(screen.getByTestId('viewer-flow-select')).toBeTruthy()
  })

  // Defect 2026-10-16: Play framed the introduction step on the whole canvas,
  // so the diagram's left part sat under the open flow sidebar.
  it('frames each played step between the panels overlaying the canvas', () => {
    const flows: Flow[] = [{
      id: 'flow-1',
      name: 'Checkout',
      diagramId: 'diagram-1',
      steps: [
        { type: 'introduction', id: 'intro', order: 0, title: 'Intro', description: '' },
        { type: 'conclusion', id: 'outro', order: 1, title: 'Outro', description: '' },
      ],
    }]
    const engine = {
      setFlowEditMode: vi.fn(),
      setFlowState: vi.fn(),
      focusOnFlowStep: vi.fn(),
    } as unknown as CanvasEngine
    const engineRef = createRef<CanvasEngine>()
    engineRef.current = engine
    const insets = { left: 340, right: 340 }

    render(<ViewerFlowPanel flows={flows} engineRef={engineRef} insets={insets} />)
    fireEvent.click(screen.getByRole('button', { name: /Play flow/ }))

    expect(engine.focusOnFlowStep).toHaveBeenLastCalledWith(flows[0], 0, insets)
  })

  it('lists and plays the steps in flow order (order key), not list order', () => {
    const flows: Flow[] = [{
      id: 'flow-1',
      name: 'Checkout',
      diagramId: 'diagram-1',
      steps: [
        { type: 'information', id: 'second', order: 0, orderKey: 'a1', title: 'Second' },
        { type: 'information', id: 'first', order: 1, orderKey: 'a0', title: 'First' },
      ],
    }]
    const engine = {
      setFlowEditMode: vi.fn(),
      setFlowState: vi.fn(),
      focusOnFlowStep: vi.fn(),
    } as unknown as CanvasEngine
    const engineRef = createRef<CanvasEngine>()
    engineRef.current = engine
    render(<ViewerFlowPanel flows={flows} engineRef={engineRef} insets={{}} />)
    const titles = screen.getAllByRole('button').map((b) => b.textContent ?? '').filter((text) => /First|Second/.test(text))
    expect(titles.map((text) => text.replace(/^\d+/, ''))).toEqual(['First', 'Second'])
    fireEvent.click(screen.getByRole('button', { name: /Play flow/ }))
    const played = (engine.focusOnFlowStep as ReturnType<typeof vi.fn>).mock.calls.at(-1)![0] as Flow
    expect(played.steps[0].id).toBe('first')
  })
})
