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
//
// After a FAILED opening the app asks the server and opens the workspace
// again when it answers. Never for an open or opening workspace, one question
// at a time, further and further apart when a healthy server refuses.
import { act, cleanup, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setActiveWorkspaceRef } from '../lib/automerge/workspace'
import { useAuthStore } from '../stores/authStore'
import { openingPhase, useAutomergeStatus } from '../stores/automergeStatusStore'
import { useModelStore } from '../stores/modelStore'

vi.mock('../lib/automerge/bridge', () => ({ startBridge: vi.fn(), stopBridge: vi.fn() }))
vi.mock('../lib/automerge/bootRef', () => ({ resolveBootWorkspaceRef: vi.fn() }))
vi.mock('../lib/auth/accountNamespace', async (original) => ({ ...(await original<object>()), enterAccountNamespace: () => 'current' }))
const { AutomergeBridge } = await import('./AutomergeBridge')
const bridge = await import('../lib/automerge/bridge')
const { resolveBootWorkspaceRef } = await import('../lib/automerge/bootRef')
const realLoad = useAuthStore.getState().load

const store = () => useAutomergeStatus.getState()
const fail = () => act(() => store().setStatus('error', 'no answer'))
const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
const online = () => act(async () => { window.dispatchEvent(new Event('online')) })
const fetchMock = vi.fn<(url: string, init: { signal: AbortSignal }) => Promise<object>>()
const down = () => Promise.reject(new TypeError('Failed to fetch'))
const answers = (config: object, me: object = {}) => (url: string) => Promise.resolve(
  { ok: true, status: 200, json: async () => (url.endsWith('/api/auth/me') ? me : config), ...(url.endsWith('/api/auth/me') ? me : {}) })
const up = answers({ stage: 'off' })
const OK = { ok: true, json: async () => ({ stage: 'off' }) }
/** The app's own boot from the session; the real one is in the last test. */
const mocks = { reload: vi.fn<() => Promise<void>>() }
/** Longer than the longest first wait (15 s, times at most 1.5). */
const FIRST = 23_000

beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(Math, 'random').mockReturnValue(0.5) // the wait itself, no drift
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.stubGlobal('fetch', fetchMock)
  fetchMock.mockReset().mockImplementation(up)
  // As the real one: another opening starts.
  mocks.reload.mockReset().mockImplementation(async () => { store().beginWorkspaceSwitch() })
  setActiveWorkspaceRef({ landscapeId: 'l1', versionId: 'v1' })
  useAuthStore.setState({ config: null, loading: true, user: null, sessionEnded: null, load: mocks.reload })
  store().beginWorkspaceSwitch()
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('reopening after a failed opening', () => {
  it('asks until the server answers, then opens once', async () => {
    fetchMock.mockImplementation(down)
    render(<AutomergeBridge />)
    fail()
    await pass(45_000)
    expect(fetchMock).toHaveBeenCalledTimes(3) // every 15 s
    expect(mocks.reload).not.toHaveBeenCalled()

    fetchMock.mockImplementation(up)
    await pass(15_000)
    expect(mocks.reload).toHaveBeenCalledTimes(1)
    act(() => store().markWorkspaceProjected('l1/v1'))
    await pass(3_600_000)
    expect(mocks.reload).toHaveBeenCalledTimes(1)
    expect(fetchMock).toHaveBeenCalledTimes(4)
  })

  it('an answer that is not ok opens nothing', async () => {
    fetchMock.mockResolvedValue({ ok: false })
    render(<AutomergeBridge />)
    fail()
    await pass(60_000)
    expect(fetchMock).toHaveBeenCalledTimes(4)
    expect(mocks.reload).not.toHaveBeenCalled()
  })

  it.each([
    ['an opening in progress', () => {}],
    ['a stalled opening', () => useAutomergeStatus.setState({ openingStalled: true })],
    ['an open workspace', () => store().markWorkspaceProjected('l1/v1')],
    ['an open workspace cut from the server', () => { store().markWorkspaceProjected('l1/v1'); store().setStatus('error') }],
  ])('%s never asks, not even when the browser is online again', async (_name, state) => {
    render(<AutomergeBridge />)
    act(state)
    await online()
    await pass(3_600_000)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(mocks.reload).not.toHaveBeenCalled()
  })

  it('an answering server that refuses every opening is asked less and less, at most every 5 minutes', async () => {
    mocks.reload.mockImplementation(async () => { store().beginWorkspaceSwitch(); store().setStatus('error', '403') })
    const at: number[] = []
    fetchMock.mockImplementation((url) => { at.push(Date.now()); return up(url) })
    render(<AutomergeBridge />)
    const t0 = Date.now()
    fail()
    await pass(30 * 60_000)
    const waits = at.map((t, i) => (t - (at[i - 1] ?? t0)) / 1000)
    expect(waits).toEqual([15, 30, 60, 120, 240, 225, 225, 225, 225, 225])
    // An unstable network does not shorten that wait.
    const before = fetchMock.mock.calls.length
    for (let i = 0; i < 20; i += 1) { await online(); await pass(4_000) }
    expect(fetchMock.mock.calls.length - before).toBeLessThanOrEqual(1)
  })

  it('a refusal counts for its workspace only, and opening it clears the count', async () => {
    mocks.reload.mockImplementation(async () => { store().beginWorkspaceSwitch(); store().setStatus('error', '403') })
    render(<AutomergeBridge />)
    fail()
    await pass(15_000 + 30_000)
    expect(mocks.reload).toHaveBeenCalledTimes(2)

    setActiveWorkspaceRef({ landscapeId: 'l2', versionId: 'v1' })
    act(() => store().beginWorkspaceSwitch())
    fail()
    await pass(15_000)
    expect(mocks.reload).toHaveBeenCalledTimes(3)

    act(() => { store().beginWorkspaceSwitch(); store().markWorkspaceProjected('l2/v1') })
    act(() => store().beginWorkspaceSwitch())
    fail()
    await pass(15_000)
    expect(mocks.reload).toHaveBeenCalledTimes(4)
  })

  it('goes on after a reopening that rejects without a status', async () => {
    mocks.reload.mockRejectedValue(new Error('lost'))
    render(<AutomergeBridge />)
    fail()
    await pass(15_000)
    await pass(30_000)
    expect(mocks.reload).toHaveBeenCalledTimes(2)
  })

  it('goes on when the app failed again, elsewhere, before React saw the change', async () => {
    let answer: (r: object) => void = () => {}
    fetchMock.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve }))
    render(<AutomergeBridge />)
    fail()
    await pass(15_000)
    await act(async () => {
      setActiveWorkspaceRef({ landscapeId: 'l2', versionId: 'v1' })
      store().beginWorkspaceSwitch()
      store().setStatus('error', 'no answer')
      answer(OK)
    })
    expect(mocks.reload).not.toHaveBeenCalled()
    await pass(15_000)
    expect(mocks.reload).toHaveBeenCalledTimes(1)
  })

  it('tabs do not come back in the same second', async () => {
    const first = async (random: number) => {
      vi.mocked(Math.random).mockReturnValue(random)
      fetchMock.mockClear()
      act(() => store().beginWorkspaceSwitch())
      const view = render(<AutomergeBridge />)
      const t0 = Date.now()
      let at = 0
      fetchMock.mockImplementation(() => { at ||= Date.now(); return down() })
      fail()
      await pass(FIRST)
      view.unmount()
      return at - t0
    }
    expect(await first(0)).toBe(7_500)
    expect(await first(0.99)).toBe(22_350)
  })

  it('"online" asks soon, and never beside a question already asked or due', async () => {
    let answer: (r: object) => void = () => {}
    fetchMock.mockImplementation(() => new Promise((resolve) => { answer = resolve }))
    render(<AutomergeBridge />)
    fail()
    await pass(14_000)
    await online() // the timer was due in 1 s: replaced, not doubled
    await online()
    await pass(1_500)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    await online() // while the question is out
    await pass(5_000)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    await act(async () => { answer(OK) })
    expect(mocks.reload).toHaveBeenCalledTimes(1)
  })

  it('gives a server that accepts and never answers 10 s, then asks again', async () => {
    const signals: AbortSignal[] = []
    vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
      const c = new AbortController()
      setTimeout(() => c.abort(), ms)
      return c.signal
    })
    fetchMock.mockImplementation((_url, { signal }) => new Promise((_resolve, reject) => {
      signals.push(signal)
      signal.addEventListener('abort', () => reject(new Error('aborted')))
    }))
    render(<AutomergeBridge />)
    fail()
    await pass(15_000 + 10_000)
    expect(signals.map((s) => s.aborted)).toEqual([true])
    await pass(15_000)
    expect(signals).toHaveLength(2)
  })

  it.each([
    ['the workspace opened after all', () => store().markWorkspaceProjected('l1/v1')],
    ['another opening started', () => store().beginWorkspaceSwitch()],
    ['the app moved to another workspace that failed too', () => {
      setActiveWorkspaceRef({ landscapeId: 'l2', versionId: 'v1' })
    }],
  ])('an answer that comes after %s reloads nothing', async (_name, change) => {
    let answer: (r: object) => void = () => {}
    fetchMock.mockImplementation(() => new Promise((resolve) => { answer = resolve }))
    render(<AutomergeBridge />)
    fail()
    await pass(15_000)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    change() // not in act: React has not run any cleanup yet
    await act(async () => { answer(OK) })
    expect(mocks.reload).not.toHaveBeenCalled()
  })

  it.each([
    ['opened', () => act(() => store().markWorkspaceProjected('l1/v1'))],
    ['switched', () => act(() => store().beginWorkspaceSwitch())],
    ['unmounted', () => cleanup()],
  ])('%s: the request is cancelled, the timer and the listener are gone', async (_name, end) => {
    let signal: AbortSignal | undefined
    fetchMock.mockImplementation((_url, init) => { signal = init.signal; return new Promise(() => {}) })
    render(<AutomergeBridge />)
    fail()
    await pass(15_000)
    expect(signal?.aborted).toBe(false)
    end()
    expect(signal?.aborted).toBe(true)
    await online()
    await pass(3_600_000)
    expect(fetchMock).toHaveBeenCalledTimes(1)

    // The same, ended while the timer runs.
    cleanup()
    act(() => store().beginWorkspaceSwitch())
    fetchMock.mockClear()
    render(<AutomergeBridge />)
    fail()
    await pass(5_000)
    end()
    await pass(3_600_000)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('a database that is down, a session that cannot be read: nothing is opened, nothing is torn down', async () => {
    fetchMock.mockImplementation(answers({ stage: 'on' }, { ok: false, status: 500 }))
    render(<AutomergeBridge />)
    fail()
    await pass(60_000)
    expect(fetchMock).toHaveBeenCalledTimes(8)
    expect(mocks.reload).not.toHaveBeenCalled()
    expect(store().openingFailed).toBe(true)
  })

  it('keeps the reason of an ended session, which the server says only once', async () => {
    fetchMock.mockImplementation(answers({ stage: 'on' }, { ok: false, status: 401, json: async () => ({ code: 'session_stale' }) }))
    render(<AutomergeBridge />)
    fail()
    await pass(15_000)
    expect(mocks.reload).toHaveBeenCalledTimes(1)
    expect(useAuthStore.getState().sessionEnded).toBe('permissions-changed')
  })

  it('a page loaded during the outage reads the user and the rights before it opens: a viewer stays locked', async () => {
    const order: string[] = []
    vi.mocked(bridge.stopBridge).mockImplementation(() => { order.push('stop'); store().clearWorkspaceProjection() })
    vi.mocked(bridge.startBridge).mockImplementation(async (ref) => {
      order.push(`start ${ref?.landscapeId} readOnly=${useModelStore.getState().workspaceReadOnly}`)
      if (order.length === 1) store().setStatus('error', 'no answer')
      else store().markWorkspaceProjected('l1/v1')
    })
    vi.mocked(resolveBootWorkspaceRef).mockResolvedValue({ landscapeId: 'l1', versionId: 'v1' })
    useAuthStore.setState({ load: realLoad })
    fetchMock.mockImplementation(down)
    render(<AutomergeBridge />)
    await act(async () => { await realLoad() })
    expect(order).toEqual(['start l1 readOnly=false'])
    expect(store().openingFailed).toBe(true)

    fetchMock.mockImplementation((url) => {
      if (url.includes('/auth/config')) return Promise.resolve({ ok: true, status: 200, json: async () => ({ stage: 'on' }) })
      if (url.includes('/auth/me')) return Promise.resolve({ ok: true, status: 200, json: async () => ({ user: { id: 'u1' }, claims: { orgId: 'o1' } }) })
      return Promise.resolve({ ok: true, status: 200, json: async () => ({ access: { enforced: true, canRead: true, canWrite: false } }) })
    })
    await pass(15_000)
    expect(order).toEqual(['start l1 readOnly=false', 'stop', 'start l1 readOnly=true'])
    expect(openingPhase(store())).toBe('open')
  })

  it('counts the refusals of openings that take a second to fail: React sees each one start', async () => {
    mocks.reload.mockImplementation(async () => {
      store().beginWorkspaceSwitch()
      setTimeout(() => store().setStatus('error', '403'), 1_000)
    })
    const at: number[] = []
    fetchMock.mockImplementation((url) => { at.push(Date.now()); return up(url) })
    render(<AutomergeBridge />)
    const t0 = Date.now()
    fail()
    await pass(9 * 60_000)
    expect(at.map((t, i) => (t - (at[i - 1] ?? t0)) / 1000)).toEqual([15, 31, 61, 121, 241])
  })

  it('never waits more than 5 minutes, whatever the drift', async () => {
    vi.mocked(Math.random).mockReturnValue(0.99)
    mocks.reload.mockImplementation(async () => { store().beginWorkspaceSwitch(); store().setStatus('error', '403') })
    const at: number[] = []
    fetchMock.mockImplementation((url) => { at.push(Date.now()); return up(url) })
    render(<AutomergeBridge />)
    fail()
    await pass(60 * 60_000)
    const waits = at.slice(1).map((t, i) => t - at[i])
    expect(waits.length).toBeGreaterThan(10)
    expect(Math.max(...waits)).toBeLessThanOrEqual(300_000)
  })

  it.each([
    ['opened, in the same tick as the answer', () => store().markWorkspaceProjected('l1/v1')],
    ['opening again, in the same tick as the answer', () => store().beginWorkspaceSwitch()],
    ['another version of the same landscape', () => setActiveWorkspaceRef({ landscapeId: 'l1', versionId: 'v2' })],
    ['unmounted', () => cleanup()],
  ])('%s: reloads nothing', async (_name, change) => {
    let answer: (r: object) => void = () => {}
    fetchMock.mockImplementation(() => new Promise((resolve) => { answer = resolve }))
    render(<AutomergeBridge />)
    fail()
    await pass(15_000)
    await act(async () => { answer(OK); change() })
    expect(mocks.reload).not.toHaveBeenCalled()
  })

  it('"online" is heard again after an unanswered question, and tabs spread over it too', async () => {
    fetchMock.mockImplementation(down)
    render(<AutomergeBridge />)
    fail()
    await pass(15_000)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    for (const [random, ms] of [[0.2, 600], [0.9, 2_700]] as const) {
      fetchMock.mockClear()
      vi.mocked(Math.random).mockReturnValue(random)
      await online()
      await pass(ms - 1)
      expect(fetchMock).not.toHaveBeenCalled()
      await pass(1)
      expect(fetchMock).toHaveBeenCalledTimes(1)
    }
  })
})
