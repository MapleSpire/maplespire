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

function start() {
  const host = {
    requestRender: vi.fn(), releaseOverlayCanvas: vi.fn(), revertToDefault: vi.fn(), notify: vi.fn(),
    acquireOverlayCanvas: () => ({ transferControlToOffscreen: () => ({}) }),
  }
  const runtime = new WorkerRuntime(
    { code: 'x', meta: { id: 'community:t:w', name: 'W', version: '1.0.0', trust: 'community' } },
    host as unknown as ThemeHost,
  )
  runtime.activate()
  FakeWorker.last.onmessage!({ data: { type: 'ready', seams: [] } })
  return { host, runtime }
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
