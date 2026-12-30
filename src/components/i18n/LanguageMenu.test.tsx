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
import { LanguageMenu } from './LanguageMenu'
import i18n, { LANGUAGE_STORAGE_KEY, LANGUAGES } from '../../lib/i18n'
import * as api from '../../lib/auth/api'
import { useAuthStore } from '../../stores/authStore'

describe('LanguageMenu', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('en')
  })

  afterEach(async () => {
    cleanup()
    vi.restoreAllMocks()
    useAuthStore.setState(useAuthStore.getInitialState(), true)
    await i18n.changeLanguage('en')
    localStorage.removeItem(LANGUAGE_STORAGE_KEY)
  })

  it('lets a signed-out visitor select a language by keyboard and return to the trigger', () => {
    const update = vi.spyOn(api, 'updateProfile')
    render(<LanguageMenu />)
    const button = screen.getByTestId('language-menu')
    fireEvent.keyDown(button, { key: 'ArrowDown' })
    expect(screen.getAllByRole('menuitemradio').map((row) => row.textContent)).toEqual(LANGUAGES.map((l) => l.name))
    expect(document.activeElement).toBe(screen.getByTestId('language-option-en'))
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' })
    expect(document.activeElement).toBe(screen.getByTestId('language-option-es'))
    fireEvent.click(document.activeElement!)
    expect(document.activeElement).toBe(button)
    expect(screen.queryByRole('menu')).toBeNull()
    expect(button.getAttribute('aria-label')).toBe('Cambiar idioma')
    expect(localStorage.getItem(LANGUAGE_STORAGE_KEY)).toBe('es')
    expect(update).not.toHaveBeenCalled()
  })

  it('keeps an option tappable when the browser blurs without focusing the next button', () => {
    render(<LanguageMenu />)
    fireEvent.click(screen.getByTestId('language-menu'))
    fireEvent.blur(screen.getByTestId('language-option-en'), { relatedTarget: null })
    fireEvent.click(screen.getByTestId('language-option-ja'))
    expect(i18n.resolvedLanguage).toBe('ja')
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('keeps a signed-in choice locally even if the profile request fails offline', async () => {
    useAuthStore.setState({
      user: { id: 'local', email: 'test@example.test', isPlatformAdmin: false },
      config: { stage: 'on', devLogin: true },
    })
    const update = vi.spyOn(api, 'updateProfile').mockRejectedValue(new Error('offline'))
    render(<LanguageMenu />)
    fireEvent.click(screen.getByTestId('language-menu'))
    await act(async () => { fireEvent.click(screen.getByTestId('language-option-ar')) })
    expect(update).toHaveBeenCalledWith({ locale: 'ar' })
    expect(document.documentElement.dir).toBe('rtl')
    expect(localStorage.getItem(LANGUAGE_STORAGE_KEY)).toBe('ar')
    fireEvent.click(screen.getByTestId('language-menu'))
    expect(screen.getByRole('menuitemradio', { name: 'العربية' }).getAttribute('aria-checked')).toBe('true')
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    expect(screen.queryByRole('menu')).toBeNull()
  })
})
