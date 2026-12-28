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

import { act, cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useThemeNoticeStore } from '../../stores/themeNoticeStore'
import { ThemeNotice, THEME_NOTICE_MS } from './ThemeNotice'

const say = (text: string) => act(() => useThemeNoticeStore.getState().say(text))
const pass = (ms: number) => act(() => { vi.advanceTimersByTime(ms) })
const notice = () => screen.queryByTestId('theme-notice')

describe('ThemeNotice', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => {
    cleanup()
    useThemeNoticeStore.getState().clear()
    vi.useRealTimers()
  })

  it('says it in a live region that was already there, then goes away', () => {
    render(<ThemeNotice />)
    const region = screen.getByRole('status')
    expect(notice()).toBeNull()
    say('stopped')
    expect(region.contains(notice())).toBe(true)
    expect(notice()!.textContent).toBe('stopped')
    pass(THEME_NOTICE_MS)
    expect(notice()).toBeNull()
  })

  it('the same words said again stay their full time', () => {
    render(<ThemeNotice />)
    say('stopped')
    pass(THEME_NOTICE_MS - 1_000)
    say('stopped')
    pass(THEME_NOTICE_MS - 1_000)
    expect(notice()).not.toBeNull()
    pass(1_000)
    expect(notice()).toBeNull()
  })

  it('does not come back with the editor once one has left it', () => {
    const view = render(<ThemeNotice />)
    say('stopped')
    view.unmount()
    render(<ThemeNotice />)
    expect(notice()).toBeNull()
  })
})
