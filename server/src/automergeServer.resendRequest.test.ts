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
import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'
import * as A from '@automerge/automerge'
import { cbor, type DocumentId, type PeerId } from '@automerge/automerge-repo'
import { Encoder } from 'cbor-x'
import { describe, expect, it } from 'vitest'
import { AuthenticatedWSServerAdapter, DROPPED_WRITE_DOCUMENTS_MAX, fencedWriteSink, headsAndNeed } from './automergeServer.js'
import type { SyncWriteGate } from './syncWriteGate.js'

const OPEN = 1
const PAUL = 'paul' as PeerId
const DOC = 'doc-1' as DocumentId

const gateThat = (allows: SyncWriteGate['allows']): SyncWriteGate => ({ process: (_message, _socket, deliver) => deliver(), allows })

function setUp() {
  const adapter = new AuthenticatedWSServerAdapter(new EventEmitter() as never)
  adapter.peerId = 'server' as PeerId
  // What was dropped still would be: one that accepts ends the record.
  adapter.writeGate = gateThat(async () => false)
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
  it('the rights gate and the ownership gate tell the adapter what they drop', () => {
    const noted = 'onDropped: ({ senderId, documentId, data }) => adapter.noteDroppedWrite(senderId, String(documentId), data),'
    const text = source('./automergeServer.ts')
    expect(source('./automergeServer.ts')).toContain('adapter.residentDoc = residentDocOf(repo)')
    for (const gate of ['adapter.writeGate = createSyncWriteGate({', 'adapter.ownershipGate = createSyncWriteGate({']) {
      const from = text.indexOf(gate)
      expect(from).toBeGreaterThan(0)
      expect(text.slice(from, text.indexOf('onDenied:', from))).toContain(noted)
    }
  })
  it('the forwarder can ask, reconnect and load, and tells the projector', () => {
    expect(source('./automergeServer.ts')).toContain('fencedChangeSink = onRecorded ? buildFencedChangeForwarder({ ...fencedForwarderPeers(adapter, repo), pool,')
    expect(source('./index.ts')).toContain('setFencedChangeForwarding((key, documentId) => staticDeltaProjector?.noteFencedChanges(key, documentId))')
  })
})

describe('what the Repo is told of a refused peer', () => {
  it('of that document only, only when it is in memory, and past the gates and the counters', async () => {
    const { adapter, connect, baseline, filter, repoSends } = setUp()
    const socket = connect(PAUL)
    const told: string[] = []
    const emitted: string[] = []
    const emit = adapter.emit.bind(adapter)
    adapter.emit = ((event, ...args) => {
      if (event === 'message') emitted.push((args[0] as { type: string }).type)
      return emit(event, ...args)
    }) as typeof adapter.emit
    adapter.on('message', (message) => { if (message.type === 'doc-unavailable') told.push(String(message.documentId)) })
    adapter.noteDroppedWrite(PAUL, DOC)
    expect(told, 'not in memory: telling would load it').toEqual([])
    adapter.residentDoc = () => baseline
    adapter.noteDroppedWrite(PAUL, DOC)
    expect(told).toEqual([DOC])
    const says = (documentId: string, changes: Uint8Array[] = []) => {
      Object.assign(adapter, { lastSocket: socket })
      // No common change yet: also what a sync started over looks like.
      const have = [{ lastSync: [], bloom: new Uint8Array() }] as never
      adapter.emit('message', {
        type: 'sync', senderId: PAUL, targetId: 'server' as PeerId, documentId: documentId as DocumentId,
        data: A.encodeSyncMessage({ heads: A.getHeads(baseline), need: [], have, changes }),
      })
      Object.assign(adapter, { lastSocket: null })
    }
    says('another-doc')
    expect(told, 'nothing was dropped there').toEqual([DOC])
    says(DOC)
    expect(told).toEqual([DOC, DOC])
    says(DOC, A.getAllChanges(baseline).slice(0, 1))
    expect(told, 'before that change, for its heads to count').toHaveLength(3)
    says(DOC)
    expect(told, 'a change of the peer went through: the rest is on its way').toHaveLength(3)
    // The right is gone again, and the peer believes it sent everything: no
    // drop will say so. The question asked in place of a repeated message does.
    repoSends(filter)
    repoSends(filter)
    await new Promise((resolve) => { setTimeout(resolve, 0) })
    expect(told, 'refused again, heard from the gates').toHaveLength(4)
    says(DOC)
    expect(told, 'and told after its messages again').toHaveLength(5)
    says(DOC, A.getAllChanges(baseline).slice(0, 1))
    adapter.noteDroppedWrite(PAUL, DOC)
    expect(told, 'dropped again').toHaveLength(7)
    says(DOC)
    expect(told).toHaveLength(8)
    expect(new Set(emitted), 'the counters see what the peer sent, only').toEqual(new Set(['sync']))
  })

  it('names what both sides share first, then what the peer said, without its changes', () => {
    const { adapter, connect, baseline } = setUp()
    connect(PAUL)
    adapter.residentDoc = () => baseline
    const [shared] = A.getAllChanges(baseline).map((change) => A.decodeChange(change).hash)
    const edited = A.change(A.clone(baseline), (doc) => { doc.name = 'refused' })
    const heard = (lastSync: string[]) => {
      const told: unknown[] = []
      const hear = (message: { type: string; data?: Uint8Array }) => {
        const sync = message.data && A.decodeSyncMessage(message.data)
        told.push(sync ? [sync.heads, sync.changes.length] : message.type)
      }
      adapter.on('message', hear as never)
      adapter.noteDroppedWrite(PAUL, DOC, A.encodeSyncMessage({
        heads: A.getHeads(edited), need: [], have: [{ lastSync, bloom: new Uint8Array() }] as never, changes: A.getChanges(baseline, edited),
      }))
      adapter.off('message', hear as never)
      return told
    }
    expect(heard([shared!])).toEqual(['doc-unavailable', [[shared], 0], [A.getHeads(edited), 0]])
    expect(heard([]), 'nothing shared yet').toEqual(['doc-unavailable'])
    expect(heard(A.getHeads(edited)), 'the server does not have it').toEqual(['doc-unavailable'])
  })

  it('never keeps the fenced change from the forwarder, even when telling fails', () => {
    const { adapter, connect, baseline } = setUp()
    connect(PAUL)
    adapter.residentDoc = () => baseline
    const told: unknown[] = []
    adapter.on('message', (message) => { told.push(message); throw new Error('the Repo failed') })
    const forwarded: unknown[] = []
    const data = new Uint8Array([1])
    fencedWriteSink(adapter, () => (message) => { forwarded.push(message) })({ type: 'sync', senderId: PAUL, documentId: DOC, data })
    expect(told, 'VACUITY: it was told, and threw').toEqual([expect.objectContaining({ type: 'doc-unavailable', senderId: PAUL, documentId: DOC })])
    expect(forwarded).toEqual([{ peerId: PAUL, documentId: DOC, data }])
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
    adapter.noteDroppedWrite(PAUL, DOC)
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
    adapter.noteDroppedWrite(PAUL, DOC)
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
      adapter.noteDroppedWrite(PAUL, documentId)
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

  it('a question that names a missing change is a reply, not a fresh start', () => {
    const { adapter, connect, sent, filter, repoSends } = setUp()
    const socket = connect(PAUL)
    adapter.noteDroppedWrite(PAUL, DOC)
    for (let n = 0; n < 3; n += 1) {
      repoSends(filter)
      Object.assign(adapter, { lastSocket: socket })
      adapter.emit('message', { type: 'sync', senderId: PAUL, targetId: 'server', documentId: DOC,
        data: A.encodeSyncMessage({ heads: [], need: ['ab'.repeat(32)], have: [], changes: [] } as never) })
      Object.assign(adapter, { lastSocket: null })
    }
    // Said once, and once more for the second question, which was no reply.
    expect(sent).toHaveLength(2)
  })

  it('a reply gets no repeated answer; a peer that speaks by itself gets one', () => {
    const { adapter, connect, sent, baseline, filter, withChanges, repoSends } = setUp()
    const socket = connect(PAUL)
    const shared = A.decodeSyncState(A.encodeSyncState({ ...A.initSyncState(), sharedHeads: A.getHeads(baseline) }))
    const data = A.generateSyncMessage(baseline, shared)[1]!
    const paulSpeaks = () => {
      Object.assign(adapter, { lastSocket: socket })
      adapter.emit('message', { type: 'sync', senderId: PAUL, targetId: 'server', documentId: DOC, data })
      Object.assign(adapter, { lastSocket: null })
      repoSends(filter)
    }
    adapter.noteDroppedWrite(PAUL, DOC)
    repoSends(filter)
    paulSpeaks()
    expect(sent, 'his reply').toHaveLength(1)
    paulSpeaks()
    expect(sent, 'his own word').toHaveLength(2)
    paulSpeaks()
    expect(sent, 'his reply to that').toHaveLength(2)
    repoSends(withChanges)
    repoSends(filter)
    expect(sent).toHaveLength(4)
    paulSpeaks()
    expect(sent, 'his reply to the news').toHaveLength(4)
  })

  it('the own word of a peer concerns one document, and does not lift the resend request', () => {
    const { adapter, connect, sent, baseline, filter, repoSends } = setUp()
    const socket = connect(PAUL)
    const OTHER = 'other-doc' as DocumentId
    const shared = A.decodeSyncState(A.encodeSyncState({ ...A.initSyncState(), sharedHeads: A.getHeads(baseline) }))
    const data = A.generateSyncMessage(baseline, shared)[1]!
    const paulSpeaks = (documentId: DocumentId) => {
      Object.assign(adapter, { lastSocket: socket })
      adapter.emit('message', { type: 'sync', senderId: PAUL, targetId: 'server', documentId, data })
      Object.assign(adapter, { lastSocket: null })
    }
    for (const documentId of [DOC, OTHER]) {
      adapter.noteDroppedWrite(PAUL, documentId)
      repoSends(filter, PAUL, documentId)
    }
    expect(sent).toHaveLength(2)
    paulSpeaks(DOC)
    paulSpeaks(OTHER)
    repoSends(filter, PAUL, OTHER)
    expect(sent, 'his reply about the other document').toHaveLength(2)

    adapter.requestResend(PAUL, DOC, baseline)
    const asked = sent.length
    for (let n = 0; n < 3; n += 1) {
      paulSpeaks(DOC)
      repoSends(filter)
    }
    expect(sent, 'the filter stays out').toHaveLength(asked)
  })

  const settled = () => new Promise<void>((resolve) => { setImmediate(resolve) })
  const GATES = ['ownershipGate', 'baselineWriteFence', 'writeGate'] as const

  it('once every gate accepts, the kept message becomes one reset, and the record ends', async () => {
    const { adapter, connect, sent, baseline, filter, repoSends } = setUp()
    connect(PAUL)
    const asked: string[] = []
    for (const gate of GATES) {
      adapter[gate] = gateThat(async (peer, documentId) => { asked.push(`${gate} ${peer} ${documentId}`); return true })
    }
    adapter.noteDroppedWrite(PAUL, DOC)
    repoSends(filter)
    await settled()
    expect(asked, 'nothing kept back, nothing asked').toEqual([])
    // Several kept while the gates are asked: one question, one reset.
    for (let n = 0; n < 3; n += 1) repoSends(filter)
    await settled()
    expect(asked).toEqual(GATES.map((gate) => `${gate} ${PAUL} ${DOC}`))
    expect(sent).toHaveLength(2)
    const reset = A.decodeSyncMessage(sent[1]!.data) as ReturnType<typeof A.decodeSyncMessage> & { supportedCapabilities?: string[] }
    expect(reset).toMatchObject({ heads: A.getHeads(baseline), need: [], changes: [] })
    expect(reset.have.map(({ lastSync }) => lastSync)).toEqual([A.getHeads(baseline)])
    expect(sent[1]).toMatchObject({ to: PAUL, documentId: DOC })
    // The record is gone: the Repo speaks as it likes.
    for (let n = 0; n < 2; n += 1) repoSends(filter)
    expect(sent).toHaveLength(4)
  })

  it.each(GATES)('nothing is asked while the %s refuses, and the next kept message asks again', async (refusing) => {
    const { adapter, connect, sent, filter, repoSends } = setUp()
    connect(PAUL)
    let refuses = true
    for (const gate of GATES) adapter[gate] = gateThat(async () => gate !== refusing || !refuses)
    adapter.noteDroppedWrite(PAUL, DOC)
    for (let n = 0; n < 2; n += 1) { repoSends(filter); await settled() }
    expect(sent).toHaveLength(1)
    refuses = false
    repoSends(filter)
    await settled()
    expect(sent).toHaveLength(2)
  })

  it('a message kept back during a question that ends in "no" is asked about in turn, with the last heads', async () => {
    const { adapter, connect, sent, baseline, filter, repoSends } = setUp()
    connect(PAUL)
    const answers: Array<(yes: boolean) => void> = []
    adapter.writeGate = gateThat(() => new Promise((resolve) => { answers.push(resolve) }))
    adapter.noteDroppedWrite(PAUL, DOC)
    for (let n = 0; n < 2; n += 1) repoSends(filter)
    const moved = A.change(A.clone(baseline), (doc) => { doc.name = 'moved' })
    const news = A.generateSyncMessage(moved, A.initSyncState())[1]!
    for (let n = 0; n < 2; n += 1) repoSends(news)
    expect(sent, 'VACUITY: the filter, then the news, once each').toHaveLength(2)
    expect(answers).toHaveLength(1)
    answers[0]!(false)
    await settled()
    expect(answers).toHaveLength(2)
    answers[1]!(true)
    await settled()
    expect(sent).toHaveLength(3)
    expect(A.decodeSyncMessage(sent[2]!.data).heads).toEqual(A.getHeads(moved))
    // The same with a "yes": the last heads too.
    adapter.noteDroppedWrite(PAUL, DOC)
    for (let n = 0; n < 2; n += 1) repoSends(filter)
    for (let n = 0; n < 2; n += 1) repoSends(news)
    const before = sent.length
    answers.pop()!(true)
    await settled()
    expect(sent).toHaveLength(before + 1)
    expect(A.decodeSyncMessage(sent.at(-1)!.data).heads).toEqual(A.getHeads(moved))
    answers.length = 2
    // A "no" with nothing kept back since is the end of it.
    adapter.noteDroppedWrite(PAUL, DOC)
    for (let n = 0; n < 2; n += 1) repoSends(filter)
    answers[2]!(false)
    await settled()
    expect(answers).toHaveLength(3)
  })

  it.each([
    ['the peer connects again', (bench: ReturnType<typeof setUp>) => { bench.connect(PAUL) }],
    ['another record replaces this one', ({ adapter, baseline }: ReturnType<typeof setUp>) => { adapter.requestResend(PAUL, DOC, baseline) }],
  ])('says nothing when %s while the gates are asked', async (_what, meanwhile) => {
    const bench = setUp()
    const { adapter, connect, sent, filter, repoSends } = bench
    connect(PAUL)
    let answer = (_yes: boolean) => {}
    adapter.writeGate = gateThat(() => new Promise((resolve) => { answer = resolve }))
    adapter.noteDroppedWrite(PAUL, DOC)
    for (let n = 0; n < 2; n += 1) repoSends(filter)
    meanwhile(bench)
    const before = sent.length
    answer(true)
    await settled()
    expect(sent).toHaveLength(before)
  })

  it('what the server asks and a peer may be unable to answer goes as a question everybody can', () => {
    const { connect, sent, baseline, filter, withChanges, repoSends } = setUp()
    connect(PAUL)
    // Edits built on ones the server never got, from two tabs.
    const lacking = (names: string[]) => {
      let doc = A.clone(baseline)
      for (const name of names) {
        const [, second] = A.getChanges(baseline, A.change(A.change(A.clone(baseline), (d) => { d.name = name }), (d) => { d.name = `${name} again` }))
        ;[doc] = A.applyChanges(doc, [second!])
      }
      return A.generateSyncMessage(doc, A.initSyncState())[1]!
    }
    const need = lacking(['one', 'two'])
    expect(A.decodeSyncMessage(need), 'VACUITY').toMatchObject({ have: [], need: [expect.any(String), expect.any(String)] })
    expect([need, filter, withChanges].map((data) => headsAndNeed(data)?.needs)).toEqual([true, false, false])
    for (const data of [need, filter, withChanges]) repoSends(data)
    expect(sent).toHaveLength(3)
    expect(A.decodeSyncMessage(sent[0]!.data)).toMatchObject({ heads: A.getHeads(baseline), need: [], have: [{ lastSync: A.getHeads(baseline) }] })
    expect(A.decodeSyncMessage(sent[0]!.data).have[0]!.bloom).toHaveLength(0)
    expect(sent.slice(1).map(({ data }) => Buffer.from(data))).toEqual([filter, withChanges].map((data) => Buffer.from(data)))
  })

  it('the server asks from the last heads the tab named that it held, not from news on their way', () => {
    const { adapter, connect, sent, baseline, repoSends } = setUp()
    const socket = connect(PAUL)
    adapter.writeGate = null
    let copy: A.Doc<unknown> | undefined = baseline
    adapter.residentDoc = () => copy
    const names = (heads: string[]) => {
      Object.assign(adapter, { lastSocket: socket })
      adapter.emit('message', {
        type: 'sync', senderId: PAUL, targetId: 'server', documentId: DOC,
        data: A.encodeSyncMessage({ heads, need: [], have: [{ lastSync: [], bloom: new Uint8Array() }], changes: [] } as never),
      })
      Object.assign(adapter, { lastSocket: null })
    }
    const [now, older] = [A.getHeads(baseline), A.decodeChange(A.getAllChanges(baseline)[5]!).hash]
    const unknown = 'ab'.repeat(32)
    const asksFrom = () => {
      repoSends(A.encodeSyncMessage({ heads: now, need: [unknown], have: [], changes: [] } as never))
      return A.decodeSyncMessage(sent.at(-1)!.data).have.map((one) => one.lastSync)
    }
    names([unknown])
    names([])
    expect(asksFrom(), 'nothing known of the tab').toEqual([now])
    names([older])
    expect(asksFrom()).toEqual([[older]])
    names([unknown])
    expect(asksFrom(), 'a head the server lacks changes nothing').toEqual([[older]])
    const later = A.decodeChange(A.getAllChanges(baseline)[9]!).hash
    names([later, unknown].sort())
    expect(asksFrom(), 'the others count beside it').toEqual([[later]])
    names([older])
    copy = undefined
    names(now)
    expect(asksFrom(), 'nor one it cannot check').toEqual([[older]])
    copy = baseline
    names(now)
    expect(asksFrom()).toEqual([now])
  })

  it('a frame that is no sync message is not read past its end', () => {
    const many = new Uint8Array(1_000).fill(0x80)
    for (const data of [undefined, null, 'text', { length: 1e15 }, new Uint8Array(), new Uint8Array([0x42]), many, new Uint8Array([0x42, 1, 2])]) {
      expect(headsAndNeed(data)).toBeNull()
    }
    // 300 heads: a count of two bytes.
    const heads = Array.from({ length: 300 }, (_, n) => n.toString(16).padStart(64, '0'))
    for (const need of [[], [heads[7]!]]) {
      const read = headsAndNeed(A.encodeSyncMessage({ heads, need, have: [], changes: [] } as never))
      expect(read).toMatchObject({ needs: need.length > 0 })
      expect(read!.heads).toHaveLength(300 * 32)
    }
  })

  it('the question of a tab the server cannot answer reaches the Repo as one it can; its changes stay', () => {
    const { adapter, connect, baseline, filter, repoSends } = setUp()
    const socket = connect(PAUL)
    adapter.writeGate = null
    adapter.residentDoc = () => baseline
    const heard: Uint8Array[] = []
    adapter.on('message', (message) => { heard.push((message as { data: Uint8Array }).data) })
    const hear = (data: Uint8Array) => {
      Object.assign(adapter, { lastSocket: socket })
      adapter.emit('message', { type: 'sync', senderId: PAUL, targetId: 'server', documentId: DOC, data })
      Object.assign(adapter, { lastSocket: null })
    }
    const edited = A.change(A.clone(baseline), (d) => { d.name = 'mine' })
    const changes = A.getChanges(baseline, edited)
    const heads = A.getHeads(edited)
    const unknown = 'ab'.repeat(32)
    const ask = (need: string[], tabHeads = heads) => {
      const question = A.encodeSyncMessage({ heads: tabHeads, need, have: [], changes } as never)
      hear(question)
      const asked = A.decodeSyncMessage(heard.at(-1)!)
      expect([...asked.heads].sort()).toEqual([...tabHeads].sort())
      expect(asked.changes).toEqual(A.decodeSyncMessage(question).changes)
      expect(asked.changes.length, 'VACUITY').toBeGreaterThan(0)
      return { need: asked.need, lastSync: asked.have.map((one) => one.lastSync), untouched: Buffer.compare(heard.at(-1)!, question) === 0 }
    }
    const [now, older] = [A.getHeads(baseline), A.decodeChange(A.getAllChanges(baseline)[5]!).hash]
    // Never a head the server does not know: the tab would send its whole copy.
    expect(ask([unknown]), 'nothing told yet').toMatchObject({ need: [], lastSync: [[]] })
    repoSends(filter)
    expect(ask([unknown])).toMatchObject({ need: [], lastSync: [now] })
    expect(ask([unknown, ...now]), 'the tab does not have what it was told').toMatchObject({ need: now, lastSync: [[]] })
    expect(ask([unknown, ...now], [older, ...heads])).toMatchObject({ need: now, lastSync: [[older]] })
    expect(ask([older]).untouched, 'the server can answer').toBe(true)
    // Too many to look up: as if the server knew nothing, but never silent.
    const many = Array.from({ length: 120 }, (_, n) => n.toString(16).padStart(64, '0'))
    expect(ask(many)).toMatchObject({ need: [], lastSync: [[]] })
    expect(ask([unknown], [...many].sort())).toMatchObject({ need: [], lastSync: [[]] })
    // Not in memory, after a restart: everything, once.
    adapter.residentDoc = () => undefined
    expect(ask([unknown, older])).toMatchObject({ need: [], lastSync: [[]] })
    hear(filter)
    expect(heard.at(-1), 'an ordinary message is not touched').toBe(filter)
    const broken = new Uint8Array([0x42, 1, 2])
    hear(broken)
    expect(heard.at(-1)).toBe(broken)
  })

  it('the same question a third time resets what the server counts as sent; once', () => {
    const { adapter, connect, baseline } = setUp()
    const socket = connect(PAUL)
    adapter.writeGate = null
    adapter.residentDoc = () => baseline
    const heard: Uint8Array[] = []
    adapter.on('message', (message) => { heard.push((message as { data: Uint8Array }).data) })
    const hear = (data: Uint8Array) => {
      Object.assign(adapter, { lastSocket: socket })
      adapter.emit('message', { type: 'sync', senderId: PAUL, targetId: 'server', documentId: DOC, data })
      Object.assign(adapter, { lastSocket: null })
      const said = A.decodeSyncMessage(heard.at(-1)!) as A.DecodedSyncMessage & { supportedCapabilities?: string[] }
      return { reset: said.supportedCapabilities?.includes('sync-reset') ?? false, asIs: heard.at(-1) === data, haves: said.have.length }
    }
    const heads = A.getHeads(baseline)
    const have = [{ lastSync: [], bloom: new Uint8Array() }]
    const question = (need: string[], more: object = {}) => A.encodeSyncMessage({ heads: [], need, have: [], changes: [], ...more } as never)
    const lacksNothing = question(heads, { have })
    expect(Array.from({ length: 5 }, () => hear(lacksNothing).reset)).toEqual([false, false, true, false, false])
    // One that lacks a change: answerable, and as it came after the reset.
    const lacksOne = question(['ab'.repeat(32)])
    expect(Array.from({ length: 5 }, () => hear(lacksOne))).toEqual([
      { reset: false, asIs: false, haves: 1 }, { reset: false, asIs: false, haves: 1 }, { reset: true, asIs: false, haves: 1 },
      { reset: false, asIs: true, haves: 0 }, { reset: false, asIs: true, haves: 0 },
    ])
    // Another question in between, or changes: nothing is lost.
    expect([lacksNothing, lacksNothing, lacksOne, lacksNothing, lacksNothing].map((data) => hear(data).reset)).not.toContain(true)
    const asksNothing = question([], { heads, have })
    expect([asksNothing, lacksNothing, lacksNothing, asksNothing, lacksNothing, lacksNothing].map((data) => hear(data).reset)).not.toContain(true)
    const withChanges = question(heads, { have, changes: A.getChanges(A.init(), baseline).slice(0, 1) })
    expect(Array.from({ length: 4 }, () => hear(withChanges).reset)).not.toContain(true)
  })

  it('several replies in flight: the exchange still ends', () => {
    const { adapter, connect, sent, baseline, filter, repoSends } = setUp()
    const socket = connect(PAUL)
    const shared = A.decodeSyncState(A.encodeSyncState({ ...A.initSyncState(), sharedHeads: A.getHeads(baseline) }))
    const data = A.generateSyncMessage(baseline, shared)[1]!
    adapter.noteDroppedWrite(PAUL, DOC)
    let inFlight = 50
    let rounds = 0
    for (; inFlight > 0 && rounds < 1_000; rounds += 1) {
      const before = sent.length
      Object.assign(adapter, { lastSocket: socket })
      adapter.emit('message', { type: 'sync', senderId: PAUL, targetId: 'server', documentId: DOC, data })
      Object.assign(adapter, { lastSocket: null })
      repoSends(filter)
      inFlight += sent.length - before - 1
    }
    expect(rounds).toBeLessThanOrEqual(101)
    expect(inFlight).toBe(0)
  })

  it('withholds the same message only: other heads always go, and other peers hear everything', () => {
    const { adapter, connect, sent, repoSends } = setUp()
    connect(PAUL)
    const MARIE = 'marie' as PeerId
    connect(MARIE)
    adapter.noteDroppedWrite(PAUL, DOC)
    const saying = (digit: string) => A.encodeSyncMessage({ heads: [digit.repeat(64)], need: [], have: [], changes: [] })
    expect(saying('a').byteLength, 'VACUITY: the same length').toBe(saying('b').byteLength)
    for (const digit of ['a', 'a', 'b', 'b']) repoSends(saying(digit))
    expect(sent).toHaveLength(2)
    for (let n = 0; n < 2; n += 1) repoSends(saying('a'), MARIE)
    expect(sent, 'no write of Marie was dropped').toHaveLength(4)
  })

  it('keeps an id of 64 characters', () => {
    const { adapter, connect, sent, filter, repoSends } = setUp()
    connect(PAUL)
    const id = 'x'.repeat(64) as DocumentId
    adapter.noteDroppedWrite(PAUL, id)
    for (let n = 0; n < 2; n += 1) repoSends(filter, PAUL, id)
    expect(sent).toHaveLength(1)
  })

  it('keeps the id, not the frame it was cut from', () => {
    setFlagsFromString('--expose_gc')
    const gc = runInNewContext('gc') as () => void
    const FRAMES = 400
    const MB = 1024 * 1024
    // Bundled strings: the decoder cuts the id out of one long string.
    const encoder = new Encoder({ bundleStrings: true, useRecords: false })
    const pad = Array.from({ length: 58 }, () => 'p'.repeat(1_000))
    const retained = (keep: (id: string) => void) => {
      gc()
      const before = process.memoryUsage().heapUsed
      for (let n = 0; n < FRAMES; n += 1) {
        const frame = encoder.encode({ documentId: String(n).padStart(40, 'd'), pad })
        keep((cbor.decode(new Uint8Array(frame)) as { documentId: string }).documentId)
      }
      gc()
      return (process.memoryUsage().heapUsed - before) / MB
    }
    const slices: string[] = []
    expect(retained((id) => slices.push(id)), 'VACUITY: a slice keeps its frame').toBeGreaterThan(15)
    const { adapter, connect } = setUp()
    connect(PAUL)
    expect(retained((id) => adapter.noteDroppedWrite(PAUL, id)), 'MB kept').toBeLessThan(5)
    expect(slices).toHaveLength(FRAMES)
  })

  it('changes do not lift the resend request: the filter stays out', () => {
    const { adapter, connect, sent, baseline, filter, withChanges, repoSends } = setUp()
    connect(PAUL)
    adapter.requestResend(PAUL, DOC, baseline)
    repoSends(withChanges)
    expect(sent).toHaveLength(2)
    repoSends(filter)
    expect(sent).toHaveLength(2)
  })

  it('keeps a bounded record: the oldest document makes room', () => {
    const { adapter, connect, sent, baseline, filter, repoSends } = setUp()
    // A tab may hold thousands of documents: a low bound would let the loop back.
    expect(DROPPED_WRITE_DOCUMENTS_MAX).toBe(10_000)
    connect(PAUL)
    adapter.noteDroppedWrite(PAUL, DOC)
    for (let n = 1; n < DROPPED_WRITE_DOCUMENTS_MAX; n += 1) adapter.noteDroppedWrite(PAUL, `other-${n}`)
    for (let n = 0; n < 2; n += 1) repoSends(filter)
    expect(sent, 'still on record').toHaveLength(1)
    adapter.noteDroppedWrite(PAUL, DOC)
    repoSends(filter)
    expect(sent, 'noted again: what was told is kept').toHaveLength(1)
    const second = 'other-1' as DocumentId
    repoSends(filter, PAUL, second)
    adapter.noteDroppedWrite(PAUL, 'one too many')
    repoSends(filter, PAUL, second)
    expect(sent, 'only the oldest is forgotten').toHaveLength(2)
    repoSends(filter)
    expect(sent, 'forgotten').toHaveLength(3)

    // No document has such an id, and a frame may hold 16 MiB of it.
    const long = 'x'.repeat(65) as DocumentId
    adapter.noteDroppedWrite(PAUL, long)
    for (let n = 0; n < 2; n += 1) repoSends(filter, PAUL, long)
    expect(sent, 'not kept').toHaveLength(5)
    // A request obeys the bound as well.
    repoSends(filter, PAUL, 'other-2' as DocumentId)
    adapter.requestResend(PAUL, DOC, baseline)
    repoSends(filter, PAUL, 'other-2' as DocumentId)
    expect(sent, 'a recent one is kept').toHaveLength(7)
    repoSends(filter, PAUL, second)
    expect(sent, 'the oldest made room for the request').toHaveLength(8)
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
