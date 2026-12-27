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

/**
 * The factory `repo.ts` hands its network router must re-derive the
 * socket URL at every socket it opens. adaptiveWebSocketClientAdapter.test.ts
 * proves `routedWebSocketAdapter` does; this file proves `repo.ts` is the one
 * that uses it. On 2026-12-20, a mutant replaced repo.ts's factory
 * with `(url) => routedWebSocketAdapter(url, () => url)` (the URL frozen at
 * construction, as before the fix) and the whole automerge suite stayed green.
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import type { PeerId } from '@automerge/automerge-repo'

type Factory = (url: string, resolveUrl: () => string) => { connect(peerId: PeerId, meta: object): void; disconnect(): void }
const captured: { factory: Factory | null } = { factory: null }

vi.mock('./networkRoute', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./networkRoute')>()
  class CapturingRouter extends actual.WorkspaceNetworkRouter<never> {
    constructor(...args: ConstructorParameters<typeof actual.WorkspaceNetworkRouter<never>>) {
      super(...args)
      captured.factory = args[1] as unknown as Factory
    }
  }
  return { ...actual, WorkspaceNetworkRouter: CapturingRouter }
})

class FakeWebSocket {
  static readonly CONNECTING = 0
  static readonly OPEN = 1
  static readonly CLOSING = 2
  static readonly CLOSED = 3
  static readonly instances: FakeWebSocket[] = []
  readyState = FakeWebSocket.CONNECTING
  binaryType = ''
  private readonly listeners = new Map<string, Set<(event: Event) => void>>()
  readonly url: string
  constructor(url: string) {
    this.url = url
    FakeWebSocket.instances.push(this)
  }
  addEventListener(type: string, listener: (event: Event) => void): void {
    const set = this.listeners.get(type) ?? new Set()
    set.add(listener)
    this.listeners.set(type, set)
  }
  removeEventListener(type: string, listener: (event: Event) => void): void { this.listeners.get(type)?.delete(listener) }
  send(): void {}
  close(): void { this.readyState = FakeWebSocket.CLOSED }
  open(): void {
    this.readyState = FakeWebSocket.OPEN
    for (const listener of this.listeners.get('open') ?? []) listener(new Event('open'))
  }
  closeWith(code: number): void {
    this.readyState = FakeWebSocket.CLOSED
    for (const listener of this.listeners.get('close') ?? []) listener({ code } as CloseEvent)
  }
}

describe('the network factory repo.ts uses', () => {
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })

  it('asks its URL again at every socket it opens, reconnects included', async () => {
    await import('./repo')
    expect(captured.factory, 'repo.ts built its router').not.toBeNull()
    vi.useFakeTimers()
    vi.stubGlobal('WebSocket', FakeWebSocket)
    let now = 'ws://h/automerge?landscapeId=L1&versionId=V2'
    const adapter = captured.factory!('ws://h/automerge?landscapeId=L1&versionId=V2', () => now)
    adapter.connect('peer-a' as PeerId, {})
    const first = FakeWebSocket.instances.at(-1)!
    expect(first.url).toBe('ws://h/automerge?landscapeId=L1&versionId=V2')
    first.open()
    now = 'ws://h/automerge?landscapeId=L1&versionId=current'
    const before = FakeWebSocket.instances.length
    first.closeWith(1012)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(FakeWebSocket.instances.length).toBeGreaterThan(before)
    expect(FakeWebSocket.instances.at(-1)!.url, 'the reconnect asks the URL of now').toBe(now)
    adapter.disconnect()
  })
})
