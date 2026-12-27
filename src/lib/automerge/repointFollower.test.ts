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

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { RepointFollower, repointRetryDelayMs } from './repointFollower'

const MOVED = { workspaceKey: 'L/current', bootedVersionId: 'V1' }

describe('following a default version that moved', () => {
  const askVersion = vi.fn<() => Promise<string | null>>()
  const follow = vi.fn()
  const reconnect = vi.fn()
  const waiting = vi.fn()
  let follower: RepointFollower

  beforeEach(() => {
    vi.useFakeTimers()
    vi.resetAllMocks()
    follower = new RepointFollower({
      askVersion, follow, reconnect, waiting,
      mayAnswerLater: (error) => (error as Error).message !== 'refused',
    }, () => 0)
  })
  afterEach(() => { follower.stop(); vi.useRealTimers() })

  const settle = () => vi.advanceTimersByTimeAsync(0)
  const delays = () => waiting.mock.calls.map(([ms]) => ms as number)

  it.each([['V2'], [null]])('follows at once when the server names %s', async (version) => {
    askVersion.mockResolvedValue(version)
    follower.moved(MOVED)
    await settle()
    expect(follow).toHaveBeenCalledTimes(1)
    expect(waiting).not.toHaveBeenCalled()
  })

  it('follows on a refusal: the boot is what tells the user', async () => {
    askVersion.mockRejectedValue(new Error('refused'))
    follower.moved(MOVED)
    await settle()
    expect(follow).toHaveBeenCalledTimes(1)
  })

  it('does not reload while the server does not answer, asks less and less often, then follows once', async () => {
    askVersion.mockRejectedValue(new Error('502'))
    follower.moved(MOVED)
    await vi.advanceTimersByTimeAsync(34_999)
    expect(askVersion).toHaveBeenCalledTimes(6)
    expect(delays()).toEqual([1_000, 2_000, 4_000, 8_000, 10_000, 10_000])
    expect(follow).not.toHaveBeenCalled()
    askVersion.mockResolvedValue('V2')
    await vi.advanceTimersByTimeAsync(60_000)
    expect(follow).toHaveBeenCalledTimes(1)
    expect(askVersion).toHaveBeenCalledTimes(7)
  })

  it('a server that names the old version reloads nothing; the socket is asked, never in a tight loop', async () => {
    askVersion.mockResolvedValue('V1')
    reconnect.mockImplementation(() => follower.moved(MOVED))
    follower.moved(MOVED)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(follow).not.toHaveBeenCalled()
    expect(reconnect.mock.calls.length).toBeGreaterThan(1)
    expect(delays().slice(0, 5)).toEqual([1_000, 2_000, 4_000, 8_000, 10_000])
  })

  describe('announced on the open socket', () => {
    const announced = () => ({ ...MOVED, settlesAt: Date.now() + 6_000 })

    it('follows at once when the server already names the new version, and says which version and until when', async () => {
      askVersion.mockResolvedValue('V2')
      const repoint = announced()
      follower.moved(repoint)
      await settle()
      expect(follow).toHaveBeenCalledTimes(1)
      // The reload's socket asks for V2 itself until the window is over: the
      // alias could still be resolved to V1 by a late router.
      expect(follow).toHaveBeenCalledWith({ versionId: 'V2', until: repoint.settlesAt })
    })

    it('says nothing about the version past the window, nor for a move that was not announced, nor when none is named', async () => {
      askVersion.mockResolvedValue('V2')
      follower.moved(MOVED)
      await settle()
      expect(follow).toHaveBeenLastCalledWith(undefined)
      // Each follow confirmed by the next socket, as a tab that followed is.
      follower.agreed()
      follower.moved({ ...MOVED, settlesAt: Date.now() - 1 })
      await settle()
      expect(follow).toHaveBeenLastCalledWith(undefined)
      follower.agreed()
      askVersion.mockResolvedValue(null)
      follower.moved(announced())
      await settle()
      expect(follow).toHaveBeenLastCalledWith(undefined)
      expect(follow).toHaveBeenCalledTimes(3)
    })

    it('an answer naming the version LEFT within the window is a stale cache: asked again soon, never reconnected, no banner', async () => {
      askVersion.mockResolvedValueOnce('V1').mockResolvedValueOnce('V1').mockResolvedValue('V2')
      follower.moved(announced())
      await vi.advanceTimersByTimeAsync(299)
      expect(askVersion).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(1)
      expect(askVersion).toHaveBeenCalledTimes(2)
      expect(follow).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(300)
      expect(follow).toHaveBeenCalledTimes(1)
      // Reconnecting inside the window could be canonicalised back onto the
      // version left by a router or cell still holding the alias.
      expect(reconnect).not.toHaveBeenCalled()
      expect(waiting).not.toHaveBeenCalled()
    })

    it('when the old version is STILL named once the window is over, the default came back: the socket is asked, as before', async () => {
      askVersion.mockResolvedValue('V1')
      follower.moved(announced())
      await vi.advanceTimersByTimeAsync(5_999)
      expect(reconnect).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(301)
      expect(reconnect).toHaveBeenCalledTimes(1)
      expect(follow).not.toHaveBeenCalled()
    })
  })

  it('asks at once when told to, and the answer it outdates is ignored', async () => {
    let answerFirst!: (version: string) => void
    askVersion.mockReturnValueOnce(new Promise((resolve) => { answerFirst = resolve }))
    follower.moved(MOVED)
    askVersion.mockResolvedValue('V2')
    follower.retryNow()
    await settle()
    answerFirst('V2')
    await settle()
    expect(follow).toHaveBeenCalledTimes(1)
  })

  it('while the socket reconnects, the button still asks', async () => {
    askVersion.mockResolvedValue('V1')
    follower.moved(MOVED)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(reconnect).toHaveBeenCalledTimes(1)
    askVersion.mockResolvedValue('V2')
    follower.retryNow()
    await settle()
    expect(follow).toHaveBeenCalledTimes(1)
  })

  it('a reload that lands back on the old version is not followed by another at once', async () => {
    askVersion.mockResolvedValue('V2')
    follow.mockImplementation(() => { if (follow.mock.calls.length < 4) follower.moved(MOVED) })
    follower.moved(MOVED)
    await settle()
    expect(follow).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(2_999)
    expect(follow).toHaveBeenCalledTimes(2)
    expect(delays()).toEqual([1_000, 2_000])
    follower.agreed()
    follower.moved(MOVED)
    await settle()
    expect(follow, 'a later move, after the tab had joined, waited').toHaveBeenCalledTimes(3)
  })

  it('the button does nothing when nothing is waited for', () => {
    expect(follower.retryNow(), 'the caller must know, to load again instead').toBe(false)
    follower.retryNow()
    expect(askVersion).not.toHaveBeenCalled()
  })

  it('a stopped session neither asks again nor acts on a late answer', async () => {
    let fail!: (error: Error) => void
    askVersion.mockReturnValueOnce(new Promise((_resolve, reject) => { fail = reject }))
    follower.moved(MOVED)
    follower.stop()
    fail(new Error('502'))
    await vi.advanceTimersByTimeAsync(60_000)
    expect(askVersion).toHaveBeenCalledTimes(1)
    expect(waiting).not.toHaveBeenCalled()
    expect(follow).not.toHaveBeenCalled()
  })

  it('the delays survive a reload, and start over once the tab has joined, or for another workspace', async () => {
    askVersion.mockRejectedValue(new Error('502'))
    for (const key of ['L/current', 'L/current', 'M/current']) {
      follower.moved({ ...MOVED, workspaceKey: key })
      await settle()
      follower.stop()
    }
    follower.agreed()
    follower.moved({ ...MOVED, workspaceKey: 'M/current' })
    await settle()
    expect(delays()).toEqual([1_000, 2_000, 1_000, 1_000])
  })

  it('a stop clears the pending attempt: the next session is not asked early by the old one', async () => {
    askVersion.mockRejectedValueOnce(new Error('502'))
    follower.moved(MOVED)
    await settle()
    expect(askVersion).toHaveBeenCalledTimes(1)
    follower.stop()
    // The next session's question never answers: only a timer could ask again.
    askVersion.mockReturnValue(new Promise(() => {}))
    follower.moved(MOVED)
    await settle()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(askVersion, 'asked once per session, by no stale timer').toHaveBeenCalledTimes(2)
  })

  // Cases for mutants found alive (2026-12-20).
  it('the pin ends with the ANNOUNCED window, however late an answer named the new version', async () => {
    const repoint = { ...MOVED, settlesAt: Date.now() + 6_000 }
    askVersion.mockResolvedValueOnce('V1').mockResolvedValueOnce('V1').mockResolvedValueOnce('V1').mockResolvedValue('V2')
    follower.moved(repoint)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(follow).toHaveBeenCalledTimes(1)
    expect(follow).toHaveBeenCalledWith({ versionId: 'V2', until: repoint.settlesAt })
  })

  it('a refusal inside an announced window follows, as outside it', async () => {
    askVersion.mockRejectedValue(new Error('refused'))
    follower.moved({ ...MOVED, settlesAt: Date.now() + 6_000 })
    await settle()
    expect(follow).toHaveBeenCalledTimes(1)
    expect(follow).toHaveBeenCalledWith(undefined)
    expect(waiting).not.toHaveBeenCalled()
  })

  it('spreads the tabs, between 1 and 15 s', () => {
    for (const attempt of [0, 3, 50]) {
      expect(repointRetryDelayMs(attempt, () => 0.999)).toBeGreaterThan(repointRetryDelayMs(attempt, () => 0))
      expect(repointRetryDelayMs(attempt, () => 0)).toBeGreaterThanOrEqual(1_000)
      expect(repointRetryDelayMs(attempt, () => 1)).toBeLessThanOrEqual(15_000)
    }
  })
})
