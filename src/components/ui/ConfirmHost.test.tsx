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

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { confirmAction } from '../../lib/confirm'
import { ConfirmHost } from './ConfirmHost'

// What this dialog guards cannot be undone: every way out but one must say no.
describe('confirmAction', () => {
  const native = vi.fn(() => true)
  beforeEach(() => { vi.stubGlobal('confirm', native) })
  afterEach(() => { cleanup(); vi.unstubAllGlobals(); native.mockClear() })

  const ask = (message = 'Delete it?\n\nThis cannot be undone.') => {
    let answer!: Promise<boolean>
    act(() => { answer = confirmAction({ message, tone: 'danger' }) })
    return answer
  }

  it('asks in the app, and says yes only on the confirm button', async () => {
    render(<ConfirmHost />)
    const accepted = ask()
    expect(screen.getByTestId('confirm-dialog').textContent).toContain('This cannot be undone.')
    fireEvent.click(screen.getByTestId('confirm-accept'))
    await expect(accepted).resolves.toBe(true)
    expect(screen.queryByTestId('confirm-dialog')).toBeNull()

    const cancelled = ask()
    fireEvent.click(screen.getByTestId('confirm-cancel'))
    await expect(cancelled).resolves.toBe(false)

    const escaped = ask()
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
    await expect(escaped).resolves.toBe(false)
    expect(native).not.toHaveBeenCalled()
  })

  it('answers no to a question replaced by another, or left without a host', async () => {
    const { unmount } = render(<ConfirmHost />)
    const first = ask('First?')
    const second = ask('Second?')
    await expect(first).resolves.toBe(false)
    expect(screen.getByTestId('confirm-dialog').textContent).toContain('Second?')
    act(() => unmount())
    await expect(second).resolves.toBe(false)
  })

  it('gives the focus back to what asked', async () => {
    render(<><button>Delete</button><ConfirmHost /></>)
    screen.getByText('Delete').focus()
    const answer = ask()
    fireEvent.click(screen.getByTestId('confirm-cancel'))
    await answer
    expect(document.activeElement).toBe(screen.getByText('Delete'))
  })

  it('still asks, through the browser, when no host is mounted', async () => {
    await expect(ask('Sure?')).resolves.toBe(true)
    expect(native).toHaveBeenCalledWith('Sure?')
  })
})
