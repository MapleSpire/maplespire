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

const h = vi.hoisted(() => ({
  check: vi.fn(), start: vi.fn(), poke: vi.fn(), stop: vi.fn(), own: vi.fn((): string | null => 'aaaaaaaaaaaaaaaa'),
}))
vi.mock('../../lib/version/safeReload', async (original) => ({ ...await original<typeof import('../../lib/version/safeReload')>(), checkBeforeReload: h.check }))
vi.mock('../../lib/version/versionWatch', () => ({
  ownClientBuild: h.own, readClientBuild: vi.fn(), readServerBuild: vi.fn(),
  startVersionWatch: (ports: unknown) => { h.start(ports); return { poke: h.poke, stop: h.stop } },
}))

import i18n from '../../lib/i18n'
import en from '../../lib/i18n/locales/en/newVersion.json'
import fr from '../../lib/i18n/locales/fr/newVersion.json'
import { NOTHING_ACCEPTED } from '../../lib/version/safeReload'
import { useAutomergeStatus } from '../../stores/automergeStatusStore'
import { useEpochHopStore } from '../../stores/epochHopStore'
import { useNewVersionStore } from '../../stores/newVersionStore'
import { NewVersionBarNotice, NewVersionStrip } from './NewVersionNotice'

const announce = (newVersion = true) => act(() => {
  (h.start.mock.calls[0]![0] as { onChange: (v: boolean) => void }).onChange(newVersion)
})
const click = async (id: string) => { await act(async () => { fireEvent.click(screen.getByTestId(id)) }) }
const said = () => screen.getByTestId('new-version-notice').querySelector('span')!.textContent
const reload = vi.fn()

describe('NewVersionNotice', () => {
  beforeEach(async () => {
    vi.clearAllMocks()
    h.own.mockReturnValue('aaaaaaaaaaaaaaaa')
    vi.stubGlobal('location', { ...window.location, pathname: '/app', reload })
    useNewVersionStore.setState({ available: false, later: false, step: { kind: 'news' }, barMounted: false })
    useEpochHopStore.setState({ retired: null })
    await i18n.changeLanguage('en')
  })
  afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.useRealTimers() })

  it('nothing until a new version is announced; gone when it is taken back; never a reload by itself', () => {
    render(<NewVersionStrip />)
    expect(screen.queryByTestId('new-version-notice')).toBeNull()
    announce()
    expect(said()).toBe('A new version is available. Reload the page.')
    expect(screen.getByTestId('new-version-notice').closest('[role=status]')).not.toBeNull()
    announce(false)
    expect(screen.queryByTestId('new-version-notice')).toBeNull()
    expect(reload).not.toHaveBeenCalled()
  })

  it('in French', async () => {
    await i18n.changeLanguage('fr')
    render(<NewVersionStrip />)
    announce()
    expect(said()).toBe('Nouvelle version disponible. Rechargez la page.')
    expect(screen.getByTestId('new-version-reload').textContent).toBe('Recharger')
  })

  it('one notice only: under the tool bar when there is one, at the top otherwise', () => {
    const { rerender } = render(<><NewVersionStrip /><div data-testid="bar"><NewVersionBarNotice /></div></>)
    announce()
    expect(screen.getAllByTestId('new-version-notice')).toHaveLength(1)
    expect(screen.getByTestId('bar').contains(screen.getByTestId('new-version-notice'))).toBe(true)
    // The card of a retired epoch floats over that place.
    act(() => useEpochHopStore.setState({ retired: { collectedAt: '', differences: [] } as never }))
    expect(screen.getByTestId('bar').contains(screen.getByTestId('new-version-notice'))).toBe(false)
    act(() => useEpochHopStore.setState({ retired: null }))
    rerender(<NewVersionStrip />)
    expect(screen.getAllByTestId('new-version-notice')).toHaveLength(1)
  })

  it('« Reload » checks first, and reloads when nothing is at risk', async () => {
    let answer!: (check: unknown) => void
    h.check.mockReturnValue(new Promise((resolve) => { answer = resolve }))
    render(<NewVersionStrip />)
    announce()
    await click('new-version-reload')
    expect(said()).toBe('Saving your changes…')
    expect(screen.queryByRole('button')).toBeNull()
    expect(reload).not.toHaveBeenCalled()
    await act(async () => answer({ kind: 'ready' }))
    expect(reload).toHaveBeenCalledTimes(1)
  })

  it('not confirmed: says what waits, and the user chooses', async () => {
    h.check.mockResolvedValue({ kind: 'unsaved', count: 2, names: ['Orders', 'Billing'] })
    render(<NewVersionStrip />)
    announce()
    await click('new-version-reload')
    expect(said()).toBe('The server has not confirmed 2 changes yet, including: Orders, Billing.')
    expect(reload).not.toHaveBeenCalled()
    await click('new-version-back')
    expect(said()).toBe('A new version is available. Reload the page.')
    expect(screen.getByTestId('new-version-notice').closest('[role=status]')).not.toBeNull()
    expect(reload).not.toHaveBeenCalled()
    await click('new-version-reload')
    h.check.mockResolvedValue({ kind: 'ready' })
    await click('new-version-reload-anyway')
    expect(h.check).toHaveBeenLastCalledWith({ ...NOTHING_ACCEPTED, unsaved: 2 })
    expect(reload).toHaveBeenCalledTimes(1)
  })

  it.each([
    [{ kind: 'unsaved', count: null, names: [] }, 'The server has not confirmed your latest changes yet.'],
    [{ kind: 'working' }, 'An action is still running (an import, a creation or a renaming). Reloading could interrupt it.'],
    [{ kind: 'unsaved', count: 1, names: [] }, 'The server has not confirmed 1 change yet.'],
    [{ kind: 'unsaved', count: 0, names: [], refused: true }, 'The server refused an action you made: it was not saved.'],
    [{ kind: 'unsaved', count: 1, names: ['Orders'], refused: true }, 'The server refused an action you made: it was not saved. The server has not confirmed 1 change yet: Orders.'],
    [{ kind: 'unsaved', count: null, names: [], refused: true }, 'The server refused an action you made: it was not saved. The server has not confirmed your latest changes yet.'],
    [{ kind: 'unreachable' }, 'The server cannot be reached, so the page could not open again. Keep this tab open and reload once the connection is back.'],
  ])('%j', async (check, sentence) => {
    h.check.mockResolvedValue(check)
    render(<NewVersionStrip />)
    announce()
    await click('new-version-reload')
    expect(said()).toBe(sentence)
    // The keyboard goes on from the answer.
    expect(document.activeElement?.closest('[data-testid=new-version-notice]')).toBeTruthy()
    expect(reload).not.toHaveBeenCalled()
  })

  it('unreachable: no way to reload anyway, the page would not come back', async () => {
    h.check.mockResolvedValue({ kind: 'unreachable' })
    render(<NewVersionStrip />)
    announce()
    await click('new-version-reload')
    expect(screen.queryByTestId('new-version-reload-anyway')).toBeNull()
  })

  it('a text not sent: shown, and the way back leads to it', async () => {
    const field = document.createElement('textarea')
    document.body.append(field)
    h.check.mockResolvedValue({ kind: 'text', field, text: 'x'.repeat(60) })
    render(<NewVersionStrip />)
    announce()
    await click('new-version-reload')
    expect(said()).toBe(`This text may not be saved: “${'x'.repeat(40)}…”. Reloading could lose it.`)
    await click('new-version-back')
    expect(document.activeElement).toBe(field)
    field.remove()
  })

  it('the text given up: the rest is checked before the reload', async () => {
    const field = document.createElement('textarea')
    h.check.mockResolvedValueOnce({ kind: 'text', field, text: 'draft' }).mockResolvedValueOnce({ kind: 'unreachable' })
    render(<NewVersionStrip />)
    announce()
    await click('new-version-reload')
    await click('new-version-reload-anyway')
    expect(h.check.mock.calls).toEqual([[NOTHING_ACCEPTED], [{ ...NOTHING_ACCEPTED, texts: ['draft'] }]])
    expect(screen.getByTestId('new-version-notice').dataset.step).toBe('unreachable')
    expect(reload).not.toHaveBeenCalled()
  })

  it('each thing given up is remembered, and « Wait » forgets them', async () => {
    h.check.mockResolvedValueOnce({ kind: 'working' }).mockResolvedValue({ kind: 'unsaved', count: null, names: [] })
    render(<NewVersionStrip />)
    announce()
    await click('new-version-reload')
    await click('new-version-reload-anyway')
    await click('new-version-reload-anyway')
    await click('new-version-back')
    await click('new-version-reload')
    expect(h.check.mock.calls.map(([accepted]) => accepted)).toEqual([
      NOTHING_ACCEPTED, { texts: [], working: true, unsaved: -1 }, { texts: [], working: true, unsaved: 0 }, NOTHING_ACCEPTED,
    ])
  })

  it('a check that fails leaves the choice, never a spinner without a button', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    h.check.mockRejectedValue(new Error('broken'))
    render(<NewVersionStrip />)
    announce()
    await click('new-version-reload')
    expect(screen.getByTestId('new-version-notice').dataset.step).toBe('unsaved')
    expect(screen.getByTestId('new-version-reload-anyway')).toBeTruthy()
    expect(reload).not.toHaveBeenCalled()
    logged.mockRestore()
  })

  it('silent while the workspace itself asks for a reload', () => {
    render(<NewVersionStrip />)
    announce()
    act(() => useAutomergeStatus.setState({ workspaceContractStale: true }))
    expect(screen.queryByTestId('new-version-notice')).toBeNull()
    act(() => useAutomergeStatus.setState({ workspaceContractStale: false }))
    expect(screen.getByTestId('new-version-notice')).toBeTruthy()
  })

  it('« Later » hides it for an hour', async () => {
    vi.useFakeTimers()
    render(<NewVersionStrip />)
    announce()
    await click('new-version-later')
    expect(screen.queryByTestId('new-version-notice')).toBeNull()
    await act(async () => { await vi.advanceTimersByTimeAsync(3_590_000) })
    expect(screen.queryByTestId('new-version-notice')).toBeNull()
    await act(async () => { await vi.advanceTimersByTimeAsync(20_000) })
    expect(screen.getByTestId('new-version-notice')).toBeTruthy()
  })

  it.each(['/share/abc', '/embed/abc'])('%s only shows: no watch', (pathname) => {
    vi.stubGlobal('location', { ...window.location, pathname, reload })
    render(<NewVersionStrip />)
    expect(h.start).not.toHaveBeenCalled()
  })

  it('no build in the page (development): no watch', () => {
    h.own.mockReturnValue(null)
    render(<NewVersionStrip />)
    expect(h.start).not.toHaveBeenCalled()
  })

  it('asks again when the network, the sync socket or the tab comes back, and stops with the page', () => {
    const { unmount } = render(<NewVersionStrip />)
    act(() => { window.dispatchEvent(new Event('online')) })
    expect(h.poke).toHaveBeenCalledTimes(1)
    act(() => useAutomergeStatus.getState().noteTransportRestored())
    expect(h.poke).toHaveBeenCalledTimes(2)
    act(() => { document.dispatchEvent(new Event('visibilitychange')) })
    expect(h.poke).toHaveBeenCalledTimes(3)
    unmount()
    expect(h.stop).toHaveBeenCalledTimes(1)
    window.dispatchEvent(new Event('online'))
    document.dispatchEvent(new Event('visibilitychange'))
    useAutomergeStatus.getState().noteTransportRestored()
    expect(h.poke).toHaveBeenCalledTimes(3)
  })

  it('both languages have the same sentences, none empty', () => {
    expect(Object.keys(fr.newVersion).sort()).toEqual(Object.keys(en.newVersion).sort())
    for (const text of [...Object.values(en.newVersion), ...Object.values(fr.newVersion)]) expect(text.trim()).not.toBe('')
  })
})
