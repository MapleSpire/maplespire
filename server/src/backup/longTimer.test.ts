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
import { setLongTimeout } from './longTimer.js'

/** Literals throughout: 2^31-1 ms is Node's limit, not a value of the module. */
const NODE_LIMIT_MS = 2_147_483_647

describe('setLongTimeout', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers() })

  it('the control: the clock under these tests overflows like Node', async () => {
    const fired = vi.fn()
    setTimeout(fired, NODE_LIMIT_MS + 1)
    await vi.advanceTimersByTimeAsync(1)
    expect(fired).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['0 ms', 0],
    ['1 min', 60_000],
    ['the limit', NODE_LIMIT_MS],
    ['the limit + 1 ms', NODE_LIMIT_MS + 1],
    ['597 h', 2_149_200_000],
    ['720 h', 2_592_000_000],
    ['three slices', 2 * NODE_LIMIT_MS + 5_000],
  ])('fires once, on time: %s', async (_, ms) => {
    const fired = vi.fn()
    setLongTimeout(fired, ms)
    if (ms > 0) await vi.advanceTimersByTimeAsync(ms - 1)
    expect(fired).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(fired).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each([['first', 1_000], ['second', NODE_LIMIT_MS + 1_000]])(
    'cancelled during the %s slice, it never fires and leaves no timer', async (_, after) => {
      const fired = vi.fn()
      const timer = setLongTimeout(fired, 2_592_000_000)
      await vi.advanceTimersByTimeAsync(after)
      expect(vi.getTimerCount()).toBe(1)
      timer.cancel()
      expect(vi.getTimerCount()).toBe(0)
      await vi.advanceTimersByTimeAsync(2_592_000_000)
      expect(fired).not.toHaveBeenCalled()
    },
  )

  it.each([[true], [false]])('keeps its hold on the process in every slice (unref: %s)', async (unref) => {
    const armed = vi.spyOn(globalThis, 'setTimeout')
    const timer = setLongTimeout(vi.fn(), 2_592_000_000)
    if (unref) timer.unref()
    await vi.advanceTimersByTimeAsync(NODE_LIMIT_MS)
    expect(armed.mock.results.map(({ value }) => (value as NodeJS.Timeout).hasRef())).toEqual([!unref, !unref])
  })
})
