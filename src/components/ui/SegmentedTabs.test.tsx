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

import { useState } from 'react'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SegmentedTabs, type SegmentedTab } from './SegmentedTabs'

type Id = 'a' | 'b' | 'c'
const TABS: SegmentedTab<Id>[] = [{ id: 'a', label: 'One' }, { id: 'b', label: 'Two' }, { id: 'c', label: 'Three' }]

function Control({ onChange, ...props }: { onChange?: (id: Id) => void } & Partial<Parameters<typeof SegmentedTabs<Id>>[0]>) {
  const [value, setValue] = useState<Id>('a')
  return <SegmentedTabs tabs={TABS} {...props} value={value} onChange={(id) => { setValue(id); onChange?.(id) }} />
}

afterEach(cleanup)

describe('SegmentedTabs', () => {
  it('moves its one pill to the option chosen', () => {
    const { container } = render(<Control />)
    const track = container.querySelector<HTMLElement>('.ms-seg')!
    expect(track.style.getPropertyValue('--seg-index')).toBe('0')
    fireEvent.click(screen.getByRole('tab', { name: 'Three' }))
    expect(track.style.getPropertyValue('--seg-index')).toBe('2')
    expect(container.querySelectorAll('.ms-seg__pill')).toHaveLength(1)
    expect(screen.getByRole('tab', { name: 'Three' }).getAttribute('aria-selected')).toBe('true')
  })

  it('reads as a radio group when it picks a value', () => {
    render(<Control semantics="choice" aria-label="Appearance" />)
    expect(screen.getByRole('radiogroup', { name: 'Appearance' })).toBeTruthy()
    expect(screen.getByRole('radio', { name: 'One' }).getAttribute('aria-checked')).toBe('true')
    expect(screen.queryByRole('tab')).toBeNull()
  })

  it('walks with the arrows, over a disabled option and around the ends', () => {
    render(<Control tabs={[TABS[0], { ...TABS[1], disabled: true }, TABS[2]]} />)
    fireEvent.keyDown(screen.getByRole('tab', { name: 'One' }), { key: 'ArrowRight' })
    expect(document.activeElement).toBe(screen.getByRole('tab', { name: 'Three' }))
    fireEvent.keyDown(screen.getByRole('tab', { name: 'Three' }), { key: 'ArrowRight' })
    expect(document.activeElement).toBe(screen.getByRole('tab', { name: 'One' }))
  })

  it('changes nothing while disabled, by click or by key', () => {
    const onChange = vi.fn()
    render(<Control disabled onChange={onChange} />)
    fireEvent.click(screen.getByRole('tab', { name: 'Two' }))
    fireEvent.keyDown(screen.getByRole('tab', { name: 'One' }), { key: 'ArrowRight' })
    expect(onChange).not.toHaveBeenCalled()
  })
})
