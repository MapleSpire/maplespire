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
import type { ThemeHost } from '../sdk/contract'
import { WorkerRuntime } from './workerRuntime'

/** The watchdog must stop a hung theme, and only that. */
class FakeWorker {
  static last: FakeWorker
  hung = false
  terminated = false
  onmessage: ((e: { data: unknown }) => void) | null = null
  onerror: ((e: unknown) => void) | null = null
  constructor() { FakeWorker.last = this }
  // Draws no frame at all, like a worker of a hidden tab, but still answers.
  postMessage(m: { type: string }) {
    if (m.type === 'ping' && !this.hung) queueMicrotask(() => this.onmessage?.({ data: { type: 'pong' } }))
  }
  terminate() { this.terminated = true }
}

function start(ready = true) {
  const finish = vi.fn()
  const host = {
    beginThemeLoading: vi.fn(() => finish),
    requestRender: vi.fn(), releaseOverlayCanvas: vi.fn(), revertToDefault: vi.fn(), notify: vi.fn(),
    acquireOverlayCanvas: () => ({ transferControlToOffscreen: () => ({}) }),
  }
  const runtime = new WorkerRuntime(
    { code: 'x', meta: { id: 'community:t:w', name: 'W', version: '1.0.0', trust: 'community' } },
    host as unknown as ThemeHost,
  )
  runtime.activate()
  if (ready) FakeWorker.last.onmessage!({ data: { type: 'ready', seams: [] } })
  return { host, runtime, finish }
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('self', globalThis)
  vi.stubGlobal('Worker', FakeWorker)
  vi.stubGlobal('OffscreenCanvas', class {})
  vi.stubGlobal('HTMLCanvasElement', class { transferControlToOffscreen() {} })
  vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks() })

describe('community theme watchdog', () => {
  it('cleans up a compile error before ready exactly once, including late messages', async () => {
    const { host, runtime, finish } = start(false)
    expect(finish).not.toHaveBeenCalled()
    const receive = FakeWorker.last.onmessage!
    receive({ data: { type: 'error', message: 'Unexpected token' } })
    expect(FakeWorker.last.terminated).toBe(true)
    runtime.deactivate()
    receive({ data: { type: 'ready', seams: [] } })
    await vi.advanceTimersByTimeAsync(10_000)
    expect(host.releaseOverlayCanvas).toHaveBeenCalledTimes(1)
    expect(finish).toHaveBeenCalledTimes(1)
    expect(host.revertToDefault).toHaveBeenCalledWith(host.notify.mock.calls[0][0])
    expect(host.revertToDefault).toHaveBeenCalledTimes(1)
    expect(host.notify).toHaveBeenCalledTimes(1)
    expect(host.requestRender).not.toHaveBeenCalled()
  })

  it('bounds initialization even when the worker never answers', async () => {
    const { host } = start(false)
    await vi.advanceTimersByTimeAsync(4_999)
    expect(host.revertToDefault).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(host.revertToDefault).toHaveBeenCalledTimes(1)
    expect(FakeWorker.last.terminated).toBe(true)
  })

  it('does not revert a new theme after an interrupted start or an isolated drawing error', async () => {
    const old = start(false)
    old.runtime.deactivate()
    const next = start()
    expect(old.finish).toHaveBeenCalledTimes(1)
    expect(next.finish).toHaveBeenCalledTimes(1)
    FakeWorker.last.onmessage!({ data: { type: 'error', message: 'hook threw' } })
    await vi.advanceTimersByTimeAsync(6_000)
    expect(old.host.revertToDefault).not.toHaveBeenCalled()
    expect(next.host.revertToDefault).not.toHaveBeenCalled()
    expect(FakeWorker.last.terminated).toBe(false)
    next.runtime.deactivate()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('keeps a healthy theme that draws no frame (hidden tab)', async () => {
    const { host, runtime } = start()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(host.revertToDefault).not.toHaveBeenCalled()
    runtime.deactivate()
  })

  it('reports nothing more once deactivated', () => {
    const { runtime } = start()
    runtime.deactivate()
    expect([FakeWorker.last.onmessage, FakeWorker.last.onerror]).toEqual([null, null])
  })

  it('stops a hung theme and reverts', async () => {
    const { host } = start()
    await vi.advanceTimersByTimeAsync(300)
    FakeWorker.last.hung = true
    await vi.advanceTimersByTimeAsync(2_000)
    expect(FakeWorker.last.terminated).toBe(true)
    expect(host.revertToDefault).toHaveBeenCalledTimes(1)
  })
})
