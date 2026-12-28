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

import { Children, isValidElement, type ReactElement, type ReactNode, useState } from 'react'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import './lib/i18n'
import { ADRDetail } from './components/decision-records/ADRDetail'
import { ADRRichEditor } from './components/decision-records/ADRRichEditor'
import { NewVersionStrip } from './components/layout/NewVersionNotice'
import { unsavedText, watchTyping } from './lib/version/unsavedText'
import { router } from './router'
import { useAutomergeStatus } from './stores/automergeStatusStore'
import { useModelStore } from './stores/modelStore'
import { useUIStore } from './stores/uiStore'

afterEach(cleanup)

describe('the new-version notice in the app', () => {
  it('the root of the app mounts the strip, once', () => {
    const Root = (router.routeTree as unknown as { options: { component: () => ReactElement<{ children: ReactNode }> } }).options.component
    const mounted = Children.toArray(Root().props.children).filter((child) => isValidElement(child) && child.type === NewVersionStrip)
    expect(mounted).toHaveLength(1)
  })

  it('a decision record, in the model at each keystroke, is no text to lose', () => {
    useAutomergeStatus.setState({ status: 'ready', projectedWorkspace: 'w' })
    useModelStore.setState({
      workspaceReadOnly: false,
      decisionRecords: [{ id: 'r1', number: 1, title: 'T', summary: '', status: 'in-progress', author: 'a', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z', content: '', related: [] }],
    } as never)
    useUIStore.setState({ selectedADRId: 'r1' })
    const stop = watchTyping()
    const { container } = render(<ADRDetail />)
    fireEvent.input(container.querySelector('textarea')!, { target: { value: 'Use Postgres' } })
    expect(useModelStore.getState().decisionRecords[0]!.summary).toBe('Use Postgres')
    expect(unsavedText()).toBeNull()
    // The link being added beside it is one, until « Add ».
    fireEvent.click([...container.querySelectorAll('button')].find((button) => button.querySelector('.lucide-plus'))!)
    const link = container.querySelector<HTMLInputElement>('input[placeholder="https://…"]')!
    fireEvent.input(link, { target: { value: 'https://wiki/decision' } })
    expect(unsavedText()?.text).toBe('https://wiki/decision')
    stop()
  })

  // Panels that need a whole workspace to render: only that the mark is on the right element.
  it.each([
    ['components/layout/RightSidebar.tsx', 'data-testid="workspace-right-sidebar"'],
    ['components/flow/FlowPanel.tsx', 'data-testid="flow-fields"'],
    ['components/layout/WorkspaceShell.tsx', 'data-testid={searchTestId}'],
    ['components/catalog/CatalogBrowser.tsx', 'data-testid={searchTestId}'],
    ['components/diagram/AddShapePanel.tsx', 'data-testid="add-shape-search"'],
    ['components/dependencies/FocusPicker.tsx', 'data-testid="focus-picker-search"'],
  ])('%s: %s saves while typing, or only searches', (file, id) => {
    const source = readFileSync(resolve(__dirname, file), 'utf8')
    const at = source.indexOf(id)
    expect(at).toBeGreaterThan(0)
    const tag = source.slice(source.lastIndexOf('\n', source.lastIndexOf('<', at)), at + 400)
    expect(tag).toContain('data-saves-while-typing')
  })
})

it('no text to lose: the title of a decision record', () => {
  useAutomergeStatus.setState({ status: 'ready', projectedWorkspace: 'w' })
  useModelStore.setState({ workspaceReadOnly: false, decisionRecords: [{ id: 'r1', number: 1, title: 'T', summary: '', status: 'in-progress', author: 'a', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z', content: '', related: [] }] } as never)
  useUIStore.setState({ selectedADRId: 'r1' })
  const stop = watchTyping(); const { container } = render(<ADRDetail />)
  fireEvent.input(container.querySelector('input[type=text]')!, { target: { value: 'New title' } })
  expect(useModelStore.getState().decisionRecords[0]!.title).toBe('New title')
  const got = unsavedText(); stop(); expect(got).toBeNull()
})

it('no text to lose: the two editors of its content', () => {
  const stop = watchTyping(); const onChange = vi.fn()
  function Held() { const [value, setValue] = useState(''); return <ADRRichEditor value={value} onChange={(v) => { onChange(v); setValue(v) }} authorLine="" /> }
  render(<Held />)
  const rich = screen.getByTestId('adr-rendered-editor')
  Object.defineProperty(rich, 'isContentEditable', { value: true })
  rich.textContent = 'body'; fireEvent.input(rich); expect(onChange).toHaveBeenCalled()
  const first = unsavedText()
  fireEvent.click([...document.querySelectorAll('button')].find((b) => /^markdown$/i.test(b.textContent!.trim()))!)
  onChange.mockReset(); fireEvent.input(screen.getByTestId('adr-markdown-editor'), { target: { value: 'raw' } }); expect(onChange).toHaveBeenCalledWith('raw')
  const second = unsavedText(); stop(); expect([first, second]).toEqual([null, null])
})
