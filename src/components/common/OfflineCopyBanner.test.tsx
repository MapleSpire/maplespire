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

import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import en from '../../lib/i18n/locales/en/diagramChrome.json'
import enModals from '../../lib/i18n/locales/en/modalsCore.json'
import fr from '../../lib/i18n/locales/fr/diagramChrome.json'
import frModals from '../../lib/i18n/locales/fr/modalsCore.json'
import { OfflineCopyBanner } from './OfflineCopyBanner'

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))

/** A copy that no longer matches the server says so, and only then. */
describe('OfflineCopyBanner', () => {
  afterEach(cleanup)

  it('adds the sentence to an outdated copy, dated or not', () => {
    for (const stamp of [{ generation: 900, completedAt: 1 }, { generation: 900 }]) {
      const { rerender } = render(<OfflineCopyBanner stamp={stamp} testId="banner" />)
      expect(screen.getByTestId('banner').textContent).not.toContain('completeOfflineOutdated')
      rerender(<OfflineCopyBanner stamp={{ ...stamp, outdated: true }} testId="banner" />)
      expect(screen.getByTestId('banner').textContent)
        .toMatch(/^diagramChrome\.addShape\.completeOffline(Undated)? diagramChrome\.addShape\.completeOfflineOutdated$/)
      // On a line of its own: after the text, it pushed the banner under the side panel.
      expect(screen.getByText('diagramChrome.addShape.completeOfflineOutdated').className).toBe('block')
      cleanup()
    }
  })

  it('has one sentence, true whatever put the server on another history, in both languages', () => {
    for (const [chrome, modals] of [[en, enModals], [fr, frModals]] as const) {
      const sentence = JSON.stringify(chrome).match(/"completeOfflineOutdated":"([^"]+)"/)?.[1]
      expect(sentence).toBeTruthy()
      expect(JSON.stringify(modals)).toContain(`"outdatedCopy":"${sentence}"`)
      expect(sentence).not.toMatch(/restor|restaur|backup|sauvegarde/i)
    }
  })
})
