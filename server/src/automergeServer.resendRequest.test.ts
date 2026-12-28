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
 * `requestResend` on the wire. The Repo's own next message carries the Bloom
 * filter again, and when it came right behind the request the client answered
 * the filter: 3 sessions of 14. So those
 * messages are not sent any more, until the peer disconnects.
 */
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import * as A from '@automerge/automerge'
import { cbor, type DocumentId, type PeerId } from '@automerge/automerge-repo'
import { describe, expect, it } from 'vitest'
import { AuthenticatedWSServerAdapter } from './automergeServer.js'

const OPEN = 1
const PAUL = 'paul' as PeerId
const DOC = 'doc-1' as DocumentId

function setUp() {
  const adapter = new AuthenticatedWSServerAdapter(new EventEmitter() as never)
  adapter.peerId = 'server' as PeerId
  const sent: Array<{ to: string; documentId: string; data: Uint8Array }> = []
  const connect = (peer: PeerId, readyState = OPEN) => {
    const socket = {
      readyState, bufferedAmount: 0, close: () => undefined,
      send: (bytes: ArrayBuffer) => {
        const { documentId, data } = cbor.decode(new Uint8Array(bytes)) as { documentId: string; data: Uint8Array }
        sent.push({ to: peer, documentId, data })
      },
    }
    ;(adapter.sockets as Record<string, unknown>)[peer] = socket
    return socket
  }
  let baseline = A.from({ name: 'one' })
  for (let n = 0; n < 20; n += 1) baseline = A.change(baseline, (doc) => { doc.name = `history ${n}` })
  /** What the Repo sends in a new session: heads and the filter, no change. */
  const [state, filter] = A.generateSyncMessage(baseline, A.initSyncState())
  /** …and to a peer that has nothing: the document. */
  const [, hello] = A.generateSyncMessage(A.init(), A.initSyncState())
  const [, met] = A.receiveSyncMessage(baseline, state, hello!)
  const withChanges = A.generateSyncMessage(baseline, met)[1]!
  const repoSends = (data: Uint8Array, to = PAUL, documentId = DOC) => {
    adapter.send({ type: 'sync', senderId: 'server' as PeerId, targetId: to, documentId, data })
    return sent.at(-1)!
  }
  const filterBytes = (data: Uint8Array) => A.decodeSyncMessage(data).have.map((have) => have.bloom.byteLength)
  return { adapter, connect, sent, baseline, filter: filter!, withChanges, repoSends, filterBytes }
}

/** Neither call site runs in a test: `startAutomergeSync` needs a whole server.
 * Removing any of the three left every suite green (2026-12-27). */
describe('the production wiring of the fenced-change forwarder', () => {
  const source = (file: string) => readFileSync(new URL(file, import.meta.url), 'utf8').replace(/^\s*(\/\/|\*).*$/gm, '').replace(/\s+/g, ' ')
  it('the fence hands what it drops to the forwarder, read at each message', () => {
    expect(source('./automergeServer.ts')).toContain('onDropped: fencedWriteSink(adapter, () => fencedChangeSink),')
  })
  it('the forwarder can ask, reconnect and load, and tells the projector', () => {
    expect(source('./automergeServer.ts')).toContain('fencedChangeSink = onRecorded ? buildFencedChangeForwarder({ ...fencedForwarderPeers(adapter, repo), pool,')
    expect(source('./index.ts')).toContain('setFencedChangeForwarding((key, documentId) => staticDeltaProjector?.noteFencedChanges(key, documentId))')
  })
})

describe('AuthenticatedWSServerAdapter.requestResend', () => {
  it('sends the request, and no later message of the session brings the filter back', () => {
    const { adapter, connect, sent, baseline, filter, repoSends, filterBytes } = setUp()
    connect(PAUL)
    expect(filterBytes(repoSends(filter).data)[0], 'VACUITY: the Repo sends a filter').toBeGreaterThan(0)
    expect(adapter.requestResend(PAUL, DOC, baseline)).toBe(true)
    expect(sent).toHaveLength(2)
    expect(sent[1]).toMatchObject({ to: PAUL, documentId: DOC })
    expect(filterBytes(sent[1].data)).toEqual([0])
    for (let n = 0; n < 3; n += 1) repoSends(filter)
    expect(sent, 'the request stays the last message').toHaveLength(2)
    adapter.noteFencedWrite(PAUL, DOC)
    repoSends(filter)
    expect(sent, 'nor does another fenced write bring it back').toHaveLength(2)
    expect(adapter.requestResend(PAUL, DOC, baseline), 'asked again').toBe(true)
    expect(sent).toHaveLength(3)
  })

  it('lets the peer know when the server\'s heads move', () => {
    const { adapter, connect, sent, baseline, repoSends } = setUp()
    connect(PAUL)
    adapter.requestResend(PAUL, DOC, baseline)
    const moved = A.change(A.clone(baseline), (doc) => { doc.name = 'the fence was lifted' })
    const news = A.generateSyncMessage(moved, A.initSyncState())[1]!
    expect(repoSends(news).data).toEqual(news)
    expect(sent).toHaveLength(2)
  })

  it('leaves alone a message with changes, another document and another peer', () => {
    const { adapter, connect, baseline, filter, withChanges, repoSends } = setUp()
    connect(PAUL)
    connect('marie' as PeerId)
    adapter.requestResend(PAUL, DOC, baseline)
    expect(A.decodeSyncMessage(withChanges).changes.length, 'VACUITY').toBeGreaterThan(0)
    expect(repoSends(withChanges).data).toEqual(withChanges)
    expect(repoSends(filter, PAUL, 'doc-2' as DocumentId).data).toEqual(filter)
    expect(repoSends(filter, 'marie' as PeerId).data).toEqual(filter)
  })

  it('after a fenced write, the same bytes are not sent twice in a row; anything else is', () => {
    const { adapter, connect, sent, filter, withChanges, repoSends, baseline } = setUp()
    connect(PAUL)
    for (let n = 0; n < 2; n += 1) repoSends(filter)
    expect(sent, 'no write was fenced: the Repo speaks as it likes').toHaveLength(2)
    adapter.noteFencedWrite(PAUL, DOC)
    for (let n = 0; n < 5; n += 1) repoSends(filter)
    expect(sent, 'once more, then never again').toHaveLength(3)
    // A message that asks for a change by name: same heads, other bytes.
    const wanted = A.change(A.clone(baseline), (doc) => { doc.name = 'an edit the server lacks' })
    const [asked, state] = A.receiveSyncMessage(A.clone(baseline), A.initSyncState(), A.generateSyncMessage(wanted, A.initSyncState())[1]!)
    const need = A.generateSyncMessage(asked, state)[1]!
    expect(A.decodeSyncMessage(need).need, 'VACUITY').toEqual(A.getHeads(wanted))
    repoSends(need)
    repoSends(need)
    expect(sent).toHaveLength(4)
    repoSends(withChanges)
    repoSends(withChanges)
    expect(sent, 'changes always go').toHaveLength(6)
    repoSends(need)
    expect(sent, 'and what was said before them may be said again').toHaveLength(7)
    repoSends(filter, PAUL, 'doc-2' as DocumentId)
    repoSends(filter, PAUL, 'doc-2' as DocumentId)
    expect(sent, 'another document is not concerned').toHaveLength(9)
  })

  it('a client that starts its sync over on the same socket is answered again, for that document only', () => {
    const { adapter, connect, sent, baseline, filter, repoSends } = setUp()
    const socket = connect(PAUL)
    const clientSays = (data: Uint8Array) => {
      Object.assign(adapter, { lastSocket: socket })
      adapter.emit('message', { type: 'sync', senderId: PAUL, targetId: 'server', documentId: DOC, data })
      Object.assign(adapter, { lastSocket: null })
    }
    const OTHER = 'doc-2' as DocumentId
    for (const documentId of [DOC, OTHER]) {
      adapter.noteFencedWrite(PAUL, documentId)
      for (let n = 0; n < 2; n += 1) repoSends(filter, PAUL, documentId)
    }
    expect(sent, 'VACUITY: the second is not sent').toHaveLength(2)
    const hello = A.generateSyncMessage(baseline, A.initSyncState())[1]!
    const shared = A.decodeSyncState(A.encodeSyncState({ ...A.initSyncState(), sharedHeads: A.getHeads(baseline) }))
    clientSays(A.generateSyncMessage(baseline, shared)[1]!)
    repoSends(filter)
    expect(sent, 'an ordinary message is no fresh start').toHaveLength(2)
    clientSays(hello)
    for (let n = 0; n < 2; n += 1) repoSends(filter)
    expect(sent, 'answered, once').toHaveLength(3)
    repoSends(filter, PAUL, OTHER)
    expect(sent, 'the other document still waits').toHaveLength(3)
    adapter.requestResend(PAUL, DOC, baseline)
    repoSends(filter)
    expect(sent).toHaveLength(4)
    clientSays(hello)
    repoSends(filter)
    expect(sent, 'after a request too').toHaveLength(5)
  })

  it('ends with the session: a peer that comes back gets the ordinary messages', () => {
    const { adapter, connect, baseline, filter, repoSends } = setUp()
    connect(PAUL)
    adapter.requestResend(PAUL, DOC, baseline)
    connect(PAUL)
    expect(repoSends(filter).data).toEqual(filter)
  })

  it('says so when nothing could be sent, and remembers nothing', () => {
    const { adapter, connect, sent, baseline, filter, repoSends } = setUp()
    expect(adapter.requestResend(PAUL, DOC, baseline), 'no socket').toBe(false)
    connect(PAUL, 2)
    expect(adapter.requestResend(PAUL, DOC, baseline), 'a closing socket').toBe(false)
    expect(sent).toEqual([])
    const slow = connect(PAUL)
    slow.send = () => { slow.readyState = 2 }
    expect(adapter.requestResend(PAUL, DOC, baseline), 'closed by the send itself').toBe(false)
    slow.readyState = OPEN
    slow.send = connect('marie' as PeerId).send
    expect(repoSends(filter).data, 'the same socket: nothing was remembered').toEqual(filter)
    connect(PAUL)
    expect(repoSends(filter).data).toEqual(filter)
  })
})
