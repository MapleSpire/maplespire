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
import en from '../../lib/i18n/locales/en/canvasViewChrome.json'
import fr from '../../lib/i18n/locales/fr/canvasViewChrome.json'
import { IncompleteDiagramNotice } from './IncompleteDiagramNotice'

const h = vi.hoisted(() => ({ fetch: vi.fn(), open: (_id: string | null) => {} }))
vi.mock('react-i18next', async (importOriginal) => ({
  ...await importOriginal<typeof import('react-i18next')>(),
  useTranslation: () => ({ t: (key: string) => key }),
}))
vi.mock('../../lib/api/http', () => ({ workspaceApiFetch: h.fetch }))
vi.mock('../../lib/automerge/bridge', () => ({
  subscribeActiveDiagramHandle: (listen: (handle: { documentId: string } | null) => void) => {
    h.open = (id) => listen(id ? { documentId: id } : null)
    h.open('docA')
    return () => {}
  },
}))

const says = (incomplete: unknown, ok = true) => h.fetch.mockImplementation(async () => ({ ok, json: async () => ({ incomplete }) }))
const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
const notice = () => screen.queryByTestId('incomplete-diagram-notice')

describe('IncompleteDiagramNotice', () => {
  beforeEach(() => { vi.useFakeTimers(); h.fetch.mockReset() })
  afterEach(() => { cleanup(); vi.useRealTimers() })

  it('says it in a polite live region that was already there, takes no click, and goes once the part is back', async () => {
    says(true)
    render(<IncompleteDiagramNotice diagramId="d1" />)
    const region = screen.getByRole('status')
    expect(notice()).toBeNull()
    await pass(0)
    expect(region.contains(notice())).toBe(true)
    expect(notice()!.textContent).toBe('canvasViewChrome.incompleteDiagram')
    expect(region.className.split(' ')).toContain('pointer-events-none')
    expect(h.fetch.mock.calls[0]![0]).toMatch(/diagram-meta\?.*view=stored-state&id=d1&doc=docA/)
    says(false)
    await pass(15_000)
    expect(notice()).toBeNull()
  })

  it('a whole diagram, a server that cannot be reached, a refusal, an answer that is not one: nothing is said', async () => {
    for (const answer of [() => says(false), () => h.fetch.mockRejectedValue(new TypeError('offline')), () => says(true, false), () => says('yes')]) {
      answer()
      render(<IncompleteDiagramNotice diagramId="d1" />)
      await pass(70_000)
      expect(h.fetch.mock.calls.length).toBeGreaterThan(1)
      expect(notice()).toBeNull()
      cleanup()
    }
  })

  it('damaged but judged only after the opening: said at the second ask', async () => {
    says(false)
    render(<IncompleteDiagramNotice diagramId="d1" />)
    await pass(0)
    says(true)
    await pass(5_000)
    expect(notice()).not.toBeNull()
  })

  it('once said, a server that stops answering takes nothing back', async () => {
    says(true)
    render(<IncompleteDiagramNotice diagramId="d1" />)
    await pass(0)
    h.fetch.mockRejectedValue(new TypeError('offline'))
    await pass(60_000)
    expect(notice()).not.toBeNull()
  })

  it('another diagram opens: gone at once, and a late answer for the first one is dropped', async () => {
    says(true)
    render(<IncompleteDiagramNotice diagramId="d1" />)
    await pass(0)
    let answer = (_: unknown) => {}
    h.fetch.mockImplementation(() => new Promise((resolve) => { answer = resolve }))
    await pass(15_000)
    act(() => { h.open('docB') })
    expect(notice()).toBeNull()
    await act(async () => { answer({ ok: true, json: async () => ({ incomplete: true }) }) })
    expect(notice()).toBeNull()
  })

  it('a hidden tab asks nothing, and asks as soon as it is looked at', async () => {
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
    says(true)
    render(<IncompleteDiagramNotice diagramId="d1" />)
    await pass(130_000)
    expect(h.fetch).not.toHaveBeenCalled()
    hidden.mockRestore()
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')); await vi.advanceTimersByTimeAsync(0) })
    expect(notice()).not.toBeNull()
  })

  // No receiver gets this alert in the shipped configuration: the text asks
  // the reader to say it, and does not claim that somebody was told.
  it('is written in both languages', () => {
    expect(fr.canvasViewChrome.incompleteDiagram).toMatch(/manquante.*Prévenez votre administrateur/)
    expect(en.canvasViewChrome.incompleteDiagram).toMatch(/missing.*Tell your administrator/)
  })
})
