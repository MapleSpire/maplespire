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
import { useAutoLayoutStore, type AutoLayoutPhase } from '../../stores/autoLayoutStore'
import en from '../../lib/i18n/locales/en/canvasViewChrome.json'
import fr from '../../lib/i18n/locales/fr/canvasViewChrome.json'
import { AutoLayoutNotice } from './AutoLayoutNotice'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, values?: object) => (values ? `${key} ${JSON.stringify(values)}` : key) }),
}))

const show = (phase: AutoLayoutPhase | null, diagramId = 'd1') => act(() => useAutoLayoutStore.setState({ diagramId, phase }))

describe('AutoLayoutNotice', () => {
  beforeEach(() => {
    show(null)
    render(<AutoLayoutNotice diagramId="d1" />)
  })
  afterEach(() => {
    cleanup()
  })

  it('shows the step of the search, and Stop ends it', () => {
    show({ kind: 'searching', step: 2, total: 3 })
    expect(screen.getByRole('status').textContent).toContain('canvasViewChrome.autoLayout.searching {"step":2,"total":3}')
    fireEvent.click(screen.getByTestId('auto-layout-stop'))
    expect(useAutoLayoutStore.getState().phase).toBeNull()
    expect(screen.queryByTestId('auto-layout-notice')).toBeNull()
  })

  it.each(['better', 'same', 'stopped', 'refused', 'failed'] as const)('says how it ended (%s)', (outcome) => {
    show({ kind: 'ended', outcome })
    expect(screen.getByTestId('auto-layout-notice').textContent).toBe(`canvasViewChrome.autoLayout.${outcome}`)
    expect(screen.queryByTestId('auto-layout-stop')).toBeNull()
  })

  it('says nothing for the quick layout, nor on another diagram, and keeps its live region', () => {
    show({ kind: 'placing' })
    expect(screen.queryByTestId('auto-layout-notice')).toBeNull()
    show({ kind: 'searching', step: 1, total: 3 }, 'd2')
    expect(screen.queryByTestId('auto-layout-notice')).toBeNull()
    expect(screen.getByRole('status')).toBeTruthy()
  })

  it('has every text in both languages', () => {
    const texts = (locale: typeof en) => locale.canvasViewChrome.autoLayout
    expect(Object.keys(texts(fr))).toEqual(Object.keys(texts(en)))
    expect(Object.keys(texts(en)).sort()).toEqual(['better', 'failed', 'refused', 'same', 'searching', 'stop', 'stopped'])
    for (const locale of [en, fr]) {
      expect(texts(locale).searching).toMatch(/\{\{step\}\}.*\{\{total\}\}/)
      expect(Object.values(texts(locale)).every((text) => text.trim().length > 0)).toBe(true)
    }
  })
})
