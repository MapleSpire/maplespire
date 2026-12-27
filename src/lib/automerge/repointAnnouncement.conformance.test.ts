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

import { afterEach, describe, expect, it, vi } from 'vitest'
import { NetworkAdapter, cbor, type Message, type PeerId } from '@automerge/automerge-repo/slim'
// The full entry, which initialises Automerge itself: a Repo is built below.
import { Repo } from '@automerge/automerge-repo'
import {
  WORKSPACE_REPOINTED_TYPE,
  DEFAULT_REPOINT_SETTLE_MS,
  MAX_REPOINT_SETTLE_MS,
  __resetRepointAnnouncementsForTest,
  forgetRepointAnnouncementFrom,
  installRepointAnnouncementHandler,
  noteRepointAnnouncement,
  parseRepointAnnouncementFrame,
  type RepointAnnouncement,
} from './repointAnnouncement'
import {
  WORKSPACE_REPOINTED_TYPE as SERVER_TYPE,
  encodeWorkspaceRepointed,
} from '../../../server/src/syncCells/repointAnnouncement.js'
import { AdaptiveWebSocketClientAdapter } from './adaptiveWebSocketClientAdapter'
import { installWorkspaceBindingHandler } from './workspaceBinding'

/**
 * THE ANNOUNCEMENT WIRE, from the server's encoder to the client's handler, and to a
 * client that predates it.
 *
 * Same two halves and same caveat as `workspaceBinding.conformance.test.ts`:
 * the type string is copied by hand in two packages, so the equality and the
 * round trip through the production decoder (`cbor` re-exported by
 * automerge-repo) are both asserted. Every negative has its control.
 */

class FakeSocket {
  static readonly CONNECTING = 0
  static readonly OPEN = 1
  static readonly CLOSING = 2
  static readonly CLOSED = 3
  static readonly instances: FakeSocket[] = []

  readyState = FakeSocket.CONNECTING
  binaryType = ''
  readonly sent: unknown[] = []
  readonly url: string
  private readonly listeners = new Map<string, Set<(event: Event) => void>>()

  constructor(url: string) {
    this.url = url
    FakeSocket.instances.push(this)
  }

  addEventListener(type: string, listener: (event: Event) => void): void {
    const set = this.listeners.get(type) ?? new Set()
    set.add(listener)
    this.listeners.set(type, set)
  }

  removeEventListener(type: string, listener: (event: Event) => void): void {
    this.listeners.get(type)?.delete(listener)
  }

  send(payload: unknown): void { this.sent.push(payload) }

  close(): void { this.readyState = FakeSocket.CLOSED }

  open(): void {
    this.readyState = FakeSocket.OPEN
    for (const listener of this.listeners.get('open') ?? []) listener(new Event('open'))
  }

  fireClose(code: number): void {
    this.readyState = FakeSocket.CLOSED
    for (const listener of this.listeners.get('close') ?? []) listener({ code } as unknown as Event)
  }

  deliver(bytes: Uint8Array): void {
    if (this.binaryType !== 'arraybuffer') throw new Error(`binaryType is '${this.binaryType}'`)
    const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
    for (const listener of this.listeners.get('message') ?? []) {
      listener({ data: buffer } as unknown as MessageEvent)
    }
  }
}

function connectedAdapter(): { socket: FakeSocket; emitted: unknown[]; adapter: AdaptiveWebSocketClientAdapter } {
  FakeSocket.instances.length = 0
  vi.stubGlobal('WebSocket', FakeSocket)
  const adapter = new AdaptiveWebSocketClientAdapter('ws://localhost/automerge')
  const emitted: unknown[] = []
  adapter.on('message', (message) => emitted.push(message))
  adapter.connect('peer-conformance' as PeerId, {})
  const socket = FakeSocket.instances[0]!
  socket.open()
  return { socket, emitted, adapter }
}

const FRAME = { landscapeId: 'L1', previousVersionId: 'V1', versionId: 'V2', settleMs: 6_000 }

afterEach(() => {
  __resetRepointAnnouncementsForTest()
  installWorkspaceBindingHandler(null)
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('workspace-repointed wire — client/server conformance', () => {
  it('is the same, namespaced type string on both sides', () => {
    expect(WORKSPACE_REPOINTED_TYPE).toBe(SERVER_TYPE)
    expect(WORKSPACE_REPOINTED_TYPE).toMatch(/^maplespire\./)
  })

  it('round-trips the server\'s bytes, the window counted from receipt', () => {
    const bytes = encodeWorkspaceRepointed(FRAME)
    expect(parseRepointAnnouncementFrame(cbor.decode(bytes), 1_000)).toEqual({
      landscapeId: 'L1', previousVersionId: 'V1', versionId: 'V2', settlesAt: 7_000,
    })
  })

  it('carries exactly the fields of the contract', () => {
    const decoded = cbor.decode(encodeWorkspaceRepointed(FRAME)) as Record<string, unknown>
    expect(Object.keys(decoded).sort()).toEqual(['landscapeId', 'previousVersionId', 'settleMs', 'type', 'versionId'])
  })

  it('refuses the frame without any one of its names, and one where nothing moved', () => {
    const decoded = cbor.decode(encodeWorkspaceRepointed(FRAME)) as Record<string, unknown>
    for (const field of ['type', 'landscapeId', 'previousVersionId', 'versionId']) {
      const damaged: Record<string, unknown> = { ...decoded }
      delete damaged[field]
      expect(parseRepointAnnouncementFrame(damaged), `dropping ${field}`).toBeNull()
    }
    expect(parseRepointAnnouncementFrame({ ...decoded, versionId: 'V1' })).toBeNull()
    // The control.
    expect(parseRepointAnnouncementFrame(decoded)).not.toBeNull()
  })

  it('a missing or absurd window falls back to the drain\'s, and a huge one is capped', () => {
    const decoded = cbor.decode(encodeWorkspaceRepointed(FRAME)) as Record<string, unknown>
    const { settleMs: _dropped, ...withoutWindow } = decoded
    void _dropped
    expect(parseRepointAnnouncementFrame(withoutWindow, 0)?.settlesAt).toBe(DEFAULT_REPOINT_SETTLE_MS)
    expect(parseRepointAnnouncementFrame({ ...decoded, settleMs: -1 }, 0)?.settlesAt).toBe(DEFAULT_REPOINT_SETTLE_MS)
    expect(parseRepointAnnouncementFrame({ ...decoded, settleMs: 'soon' }, 0)?.settlesAt).toBe(DEFAULT_REPOINT_SETTLE_MS)
    expect(parseRepointAnnouncementFrame({ ...decoded, settleMs: 1e9 }, 0)?.settlesAt).toBe(MAX_REPOINT_SETTLE_MS)
  })

  it('reaches the handler through the REAL adapter, is not emitted as an Automerge message, and is not a binding', () => {
    const seen: RepointAnnouncement[] = []
    const bindings: unknown[] = []
    installRepointAnnouncementHandler((announcement) => seen.push(announcement))
    installWorkspaceBindingHandler((binding) => bindings.push(binding))
    const { socket, emitted } = connectedAdapter()

    socket.deliver(encodeWorkspaceRepointed(FRAME))

    expect(seen.map(({ previousVersionId, versionId }) => [previousVersionId, versionId])).toEqual([['V1', 'V2']])
    expect(emitted).toEqual([])
    expect(bindings).toEqual([])
    // Liveness witness on the same socket.
    socket.deliver(Uint8Array.from(cbor.encode({ type: 'sync', documentId: 'd1', senderId: 'a', targetId: 'b' })))
    expect(emitted).toHaveLength(1)
  })

  it('kept for a handler installed later, unless its socket closed first', () => {
    const { socket } = connectedAdapter()
    socket.deliver(encodeWorkspaceRepointed(FRAME))
    const late: RepointAnnouncement[] = []
    installRepointAnnouncementHandler((announcement) => late.push(announcement))
    expect(late).toHaveLength(1)

    installRepointAnnouncementHandler(null)
    const second = connectedAdapter()
    second.socket.deliver(encodeWorkspaceRepointed(FRAME))
    second.socket.fireClose(1006)
    const none: RepointAnnouncement[] = []
    installRepointAnnouncementHandler((announcement) => none.push(announcement))
    expect(none).toEqual([])
  })

  it('a kept announcement is dropped with its own transport only', () => {
    const mine = { name: 'mine' }
    noteRepointAnnouncement({ landscapeId: 'L1', previousVersionId: 'V1', versionId: 'V2', settlesAt: 0 }, mine)
    forgetRepointAnnouncementFrom({ name: 'another' })
    const seen: RepointAnnouncement[] = []
    installRepointAnnouncementHandler((announcement) => seen.push(announcement))
    expect(seen).toHaveLength(1)
  })

  it('a handler that throws does not reach the adapter', () => {
    installRepointAnnouncementHandler(() => { throw new Error('policy fault') })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const { socket, emitted } = connectedAdapter()
    expect(() => socket.deliver(encodeWorkspaceRepointed(FRAME))).not.toThrow()
    socket.deliver(Uint8Array.from(cbor.encode({ type: 'sync', documentId: 'd1', senderId: 'a', targetId: 'b' })))
    expect(emitted).toHaveLength(1)
    warn.mockRestore()
  })
})

/**
 * A tab running the PREVIOUS client: its adapter does not know the type and
 * emits it upward like any message. What it meets there is automerge-repo's
 * own `NetworkSubsystem`, the version installed. The frame must be dropped
 * there, without a throw and without reaching the repo's listeners (the
 * bridge's `markReady` listens to the subsystem's `message`). The browser half
 * of this case is the old web image against the new server.
 */
class PreviousClientAdapter extends NetworkAdapter {
  isReady(): boolean { return true }
  whenReady(): Promise<void> { return Promise.resolve() }
  connect(peerId: PeerId): void { this.peerId = peerId }
  send(_message: Message): void { void _message }
  disconnect(): void {}
  /** What the previous adapter did with any frame it did not recognise. */
  receive(bytes: Uint8Array): void { this.emit('message', cbor.decode(bytes) as Message) }
}

describe('a tab still on the previous client', () => {
  it('drops the announcement in NetworkSubsystem, and keeps syncing', async () => {
    const adapter = new PreviousClientAdapter()
    const repo = new Repo({ network: [adapter], peerId: 'old-client' as PeerId })
    const reached: unknown[] = []
    repo.networkSubsystem.on('message', (message) => reached.push(message))
    await Promise.resolve()

    expect(() => adapter.receive(encodeWorkspaceRepointed(FRAME))).not.toThrow()
    expect(reached).toEqual([])

    // The control: an ordinary repo message on the same adapter does get through.
    adapter.receive(Uint8Array.from(cbor.encode({
      type: 'ephemeral', senderId: 'server', targetId: 'old-client', documentId: 'd1', sessionId: 's', count: 1, data: new Uint8Array([1]),
    })))
    expect(reached).toHaveLength(1)
    await repo.shutdown()
  })
})
