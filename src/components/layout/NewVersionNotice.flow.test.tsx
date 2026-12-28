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
import { StrictMode } from 'react'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const OLD = 'aaaaaaaaaaaaaaaa'
const NEW = 'bbbbbbbbbbbbbbbb'
const S1 = '1111111111111111'

const h = vi.hoisted(() => ({ writeEditsNow: vi.fn(), flush: vi.fn(async () => {}), entities: [] as unknown[], key: '' }))
vi.mock('../../lib/automerge/bridge', () => ({ writeEditsNow: h.writeEditsNow }))
vi.mock('../../lib/automerge/repo', () => ({ repo: { flush: h.flush } }))
vi.mock('../../lib/automerge/entityIntents', () => ({
  pendingEntityIntents: { pending: (key: string) => { h.key = key; return h.entities }, pendingCount: () => h.entities.length },
}))
vi.mock('../../lib/automerge/placementIntents', () => ({ pendingPlacementIntents: { pendingCount: () => 0 } }))
vi.mock('../../lib/automerge/diagramMemberIntents', () => ({ diagramMemberIntents: { pendingCount: () => 0 } }))

import '../../lib/i18n'
import { NewVersionStrip } from './NewVersionNotice'
import { useAutomergeStatus } from '../../stores/automergeStatusStore'
import { useNewVersionStore } from '../../stores/newVersionStore'
import { useWorkspaceStore } from '../../stores/workspaceStore'
import { workspaceRefKey } from '../../lib/automerge/workspace'
import { __forgetRefusalForTest, checkBeforeReload } from '../../lib/version/safeReload'
import { startVersionWatch } from '../../lib/version/versionWatch'
import { unsavedText, watchTyping } from '../../lib/version/unsavedText'

const reload = vi.fn()
let client: string | null = NEW
let server: string | null = S1
let page: string | null = 'page'
let delay = 0
let fetched: string[] = []
const step = () => screen.queryByTestId('new-version-notice')?.getAttribute('data-step') ?? null
const after = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })

beforeEach(() => {
  vi.useFakeTimers()
  __forgetRefusalForTest()
  reload.mockReset(); h.flush.mockReset().mockResolvedValue(undefined); h.writeEditsNow.mockReset(); h.entities = []
  client = NEW; server = S1; page = 'page'; delay = 0; fetched = []
  vi.stubGlobal('location', { ...window.location, pathname: '/app', reload })
  vi.stubGlobal('fetch', vi.fn((url: string, init: { signal?: AbortSignal }) => new Promise((resolve, reject) => {
    fetched.push(url)
    init.signal?.addEventListener('abort', () => reject(new Error('timeout')))
    const build = url.endsWith('version.json') ? client : url === '/' ? page : server
    setTimeout(() => (build ? resolve({ ok: true, json: async () => ({ build }) }) : reject(new Error('down'))), delay)
  })))
  document.head.innerHTML = `<meta name="maplespire-build" content="${OLD}">`
  useNewVersionStore.setState({ available: false, later: false, step: { kind: 'news' }, barMounted: false })
  useAutomergeStatus.setState({ status: 'ready', projectedWorkspace: 'w' })
})
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.useRealTimers(); document.head.innerHTML = ''; document.body.innerHTML = '' })

const shown = async () => { const view = render(<NewVersionStrip />); await after(61_000); expect(step()).toBe('news'); return view }
const press = (id: string) => act(async () => { fireEvent.click(screen.getByTestId(id)) })

describe('NewVersionNotice with its real watch', () => {
  it('one of the three asks of a round disagrees: nothing (asks 2 and 3)', async () => {
    const onChange = vi.fn()
    let at = -1
    let nth = 0
    const w = startVersionWatch({ own: OLD, readClient: async () => NEW, readServer: async () => { nth = Date.now() === at ? nth + 1 : 1; at = Date.now(); return nth === 3 ? 'c'.repeat(16) : S1 }, online: () => true, onChange })
    await vi.advanceTimersByTimeAsync(600_000)
    w.stop()
    expect(onChange).not.toHaveBeenCalled()
  })
  it('poke while a slow answer is awaited does not start a second round', async () => {
    const readClient = vi.fn(() => new Promise<string>((r) => { setTimeout(() => r(OLD), 90_000) }))
    const w = startVersionWatch({ own: OLD, readClient, readServer: async () => S1, online: () => true, onChange: vi.fn() })
    await vi.advanceTimersByTimeAsync(70_000)
    w.poke()
    await vi.advanceTimersByTimeAsync(0)
    w.stop()
    expect(readClient).toHaveBeenCalledTimes(1)
  })
  it('stopped while the last answer is on its way: silent', async () => {
    const onChange = vi.fn()
    const slow = (v: string) => () => new Promise<string>((r) => { setTimeout(() => r(v), 1_000) })
    const w = startVersionWatch({ own: OLD, readClient: slow(NEW), readServer: slow(S1), online: () => true, onChange })
    await vi.advanceTimersByTimeAsync(3 * 22_000 + 1_500)
    expect(onChange).not.toHaveBeenCalled()
    w.stop()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(onChange).not.toHaveBeenCalled()
  })
  it('a poke a minute after the last question asks at once', async () => {
    const readClient = vi.fn(async () => OLD)
    const w = startVersionWatch({ own: OLD, readClient, readServer: async () => S1, online: () => true, onChange: vi.fn() })
    await vi.advanceTimersByTimeAsync(61_000)
    w.poke()
    await vi.advanceTimersByTimeAsync(0)
    w.stop()
    expect(readClient).toHaveBeenCalledTimes(2)
  })
  it('one web server still old, always met by the first question only: nothing', async () => {
    const onChange = vi.fn()
    let n = 0
    const w = startVersionWatch({ own: OLD, readClient: async () => (n++ % 4 === 0 ? NEW : OLD), readServer: async () => S1, online: () => true, onChange })
    await vi.advanceTimersByTimeAsync(600_000)
    w.stop()
    expect(onChange).not.toHaveBeenCalled()
  })
  it.each([['/', 5_000], ['/version.json', 10_000]])('%s has a time limit', async (url, limit) => {
    const timeout = vi.spyOn(AbortSignal, 'timeout')
    if (url === '/') void checkBeforeReload()
    else render(<NewVersionStrip />)
    await after(1)
    expect([...new Set(timeout.mock.calls.flat())]).toEqual([limit])
    timeout.mockRestore()
  })
  it('the real watch behind the strip: both addresses, typed text heard', async () => {
    await shown()
    expect(new Set(fetched)).toEqual(new Set(['/version.json', '/api/health']))
    document.body.insertAdjacentHTML('beforeend', '<textarea id="d"></textarea>')
    const field = document.querySelector<HTMLTextAreaElement>('#d')!
    field.value = 'draft'; field.dispatchEvent(new Event('input', { bubbles: true }))
    await press('new-version-reload')
    await after(200)
    expect(step()).toBe('text')
    expect(reload).not.toHaveBeenCalled()
  })
  it('server down, client changed: nothing', async () => {
    server = null
    render(<NewVersionStrip />)
    await after(600_000)
    expect(step()).toBeNull()
    expect(fetched.filter((u) => u === '/version.json').length).toBeGreaterThan(3)
    client = OLD; server = 'c'.repeat(16)
    await after(600_000)
    expect(step()).toBeNull()
  })
  it('offline: nothing asked', async () => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    render(<NewVersionStrip />)
    await after(600_000)
    vi.restoreAllMocks()
    expect(fetched).toEqual([])
  })
  it('a tab that goes to the background asks nothing', async () => {
    client = OLD
    render(<NewVersionStrip />)
    await after(61_000)
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
    document.dispatchEvent(new Event('visibilitychange'))
    await after(0)
    vi.restoreAllMocks()
    expect(fetched).toHaveLength(1)
  })
  it('unmounted: typing is no longer remembered', async () => {
    const view = await shown()
    view.unmount()
    document.body.innerHTML = '<textarea></textarea>'
    const field = document.querySelector('textarea')!
    field.value = 'x'; field.dispatchEvent(new Event('input', { bubbles: true }))
    expect(unsavedText()).toBeNull()
  })
  it('store: a new announcement is fresh news, « Later » or a refusal before it forgotten', () => {
    const s = useNewVersionStore.getState()
    s.setAvailable(true); s.setStep({ kind: 'unreachable' }); s.setLater(true)
    expect(useNewVersionStore.getState().step).toEqual({ kind: 'news' })
    s.setStep({ kind: 'unreachable' })
    s.setAvailable(false); s.setAvailable(true)
    expect(useNewVersionStore.getState()).toMatchObject({ later: false, step: { kind: 'news' } })
  })
  it('React renders the closing of a field after the blur', async () => {
    document.body.innerHTML = '<textarea></textarea>'
    const stop = watchTyping()
    const field = document.querySelector('textarea')!
    field.addEventListener('blur', () => { void Promise.resolve().then(() => field.remove()) })
    field.focus(); field.value = 'n'; field.dispatchEvent(new Event('input', { bubbles: true }))
    let out: unknown
    void checkBeforeReload().then((c) => { out = c })
    await vi.advanceTimersByTimeAsync(300)
    stop()
    expect(out).toEqual({ kind: 'ready' })
  })
  it('a slow local save is waited for', async () => {
    h.flush.mockReturnValue(new Promise((r) => { setTimeout(r, 2_000) }))
    let out: unknown = 'waiting'
    void checkBeforeReload().then((c) => { out = c })
    await vi.advanceTimersByTimeAsync(1_500)
    expect(out).toBe('waiting')
    await vi.advanceTimersByTimeAsync(700)
    expect(out).toEqual({ kind: 'ready' })
  })
  it('a refused local save does not leave « Saving » for ever', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    h.flush.mockRejectedValue(new Error('quota'))
    let out: unknown = 'waiting'
    checkBeforeReload().then((c) => { out = c }, () => { out = 'threw' })
    await vi.advanceTimersByTimeAsync(500)
    expect(out).toEqual({ kind: 'ready' })
  })
  it('asks the journals of the open workspace', async () => {
    void checkBeforeReload()
    await vi.advanceTimersByTimeAsync(300)
    expect(h.key).toBe(workspaceRefKey(useWorkspaceStore.getState().ref))
  })
  it('a rich text (contenteditable) counts', () => {
    const stop = watchTyping()
    document.body.innerHTML = '<div contenteditable="true">hi</div>'
    const el = document.querySelector('div')!
    Object.defineProperty(el, 'isContentEditable', { value: true })
    el.dispatchEvent(new Event('input', { bubbles: true }))
    const got = unsavedText()?.text
    stop()
    expect(got).toBe('hi')
  })
})

describe('a reload asked for, step by step, further cases', () => {
  it('two clicks in the same instant: one check', async () => {
    await shown()
    const button = screen.getByTestId('new-version-reload')
    await act(async () => { button.click(); button.click() })
    await after(300)
    expect(h.writeEditsNow).toHaveBeenCalledTimes(1)
    expect(reload).toHaveBeenCalledTimes(1)
  })
  it('writeEditsNow throws: the notice must leave « Saving »', async () => {
    h.writeEditsNow.mockImplementation(() => { throw new Error('flushWrite') })
    const swallow = () => {}
    process.on('unhandledRejection', swallow)
    await shown()
    await press('new-version-reload')
    await after(60_000)
    process.off('unhandledRejection', swallow)
    expect(step()).not.toBe('saving')
  })
  it('slow client answer (9 s) and unsaved: says so by 5.5 s', async () => {
    await shown()
    delay = 9_000
    useAutomergeStatus.setState({ status: 'saving' })
    await press('new-version-reload')
    await after(5_500)
    expect(step()).not.toBe('saving')
  })
  it('the clock goes back an hour during the wait: still answers', async () => {
    await shown()
    useAutomergeStatus.setState({ status: 'saving' })
    await press('new-version-reload')
    await after(1_000)
    vi.setSystemTime(Date.now() - 3_600_000)
    await after(10_000)
    expect(step()).not.toBe('saving')
  })
  it.each([
    ['the server is down', () => { page = null }, 'unreachable'],
    ['edits wait', () => { h.entities = [{ op: 'upsert', snapshot: { name: 'Orders' } }] }, 'unsaved'],
  ])('a draft given up while %s: that is said too, and nothing reloads', async (_name, prepare, then) => {
    await shown()
    prepare()
    document.body.insertAdjacentHTML('beforeend', '<textarea id="d"></textarea>')
    const field = document.querySelector<HTMLTextAreaElement>('#d')!
    field.value = 'draft'; field.dispatchEvent(new Event('input', { bubbles: true }))
    await press('new-version-reload')
    await after(300)
    expect(step()).toBe('text')
    await press('new-version-reload-anyway')
    await after(5_300)
    expect(step()).toBe(then)
    expect(reload).not.toHaveBeenCalled()
  })
  it('shown, then one web server of two back on the old version: the news stays', async () => {
    await shown()
    let turn = 0
    const real = fetch
    vi.stubGlobal('fetch', (url: string, init: RequestInit) => { if (url === '/version.json') client = turn++ % 2 ? NEW : OLD; return real(url, init) })
    for (let i = 0; i < 6; i += 1) { await after(300_000); expect(step()).toBe('news') }
  })
  it('news withdrawn during the check: no reload', async () => {
    await shown()
    useAutomergeStatus.setState({ status: 'saving' })
    await press('new-version-reload')
    await after(500)
    act(() => useNewVersionStore.getState().setAvailable(false))
    useAutomergeStatus.setState({ status: 'ready' })
    await after(500)
    expect(step()).toBeNull()
    expect(reload).not.toHaveBeenCalled()
  })
  it('withdrawn then announced again during the check: an old answer does not reload', async () => {
    await shown()
    useAutomergeStatus.setState({ status: 'saving' })
    await press('new-version-reload')
    await after(500)
    act(() => { useNewVersionStore.getState().setAvailable(false); useNewVersionStore.getState().setAvailable(true) })
    expect(step()).toBe('news')
    useAutomergeStatus.setState({ status: 'ready' })
    await after(500)
    expect(reload).not.toHaveBeenCalled()
  })
  it('StrictMode: one watch, text heard, one reload', async () => {
    render(<StrictMode><NewVersionStrip /></StrictMode>)
    await after(61_000)
    expect(step()).toBe('news')
    // first round of each mount asks the client; only one confirmation follows
    expect(fetched.filter((u) => u === '/api/health').length).toBeLessThanOrEqual(15)
    await press('new-version-reload')
    await after(300)
    expect(reload).toHaveBeenCalledTimes(1)
  })
  it('tab v1, news v2, then v3: still one news', async () => {
    await shown()
    client = 'c'.repeat(16)
    await after(1_200_000)
    expect(step()).toBe('news')
  })
  it('an edit made while it waits, confirmed late: not ready before it', async () => {
    await shown()
    useAutomergeStatus.setState({ status: 'saving' })
    await press('new-version-reload')
    await after(1_000)
    act(() => useAutomergeStatus.setState({ status: 'ready' }))
    h.entities = [{ op: 'upsert', snapshot: { name: 'Late' } }]
    await after(5_000)
    expect(reload).not.toHaveBeenCalled()
    expect(step()).toBe('unsaved')
  })
  it('slow answers (9 s each) still end in the news', async () => {
    delay = 9_000
    render(<NewVersionStrip />)
    await after(240_000)
    expect(step()).toBe('news')
  })
})
