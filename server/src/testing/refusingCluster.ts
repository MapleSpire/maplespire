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

import { once } from 'node:events'
import { createServer, type AddressInfo, type Socket } from 'node:net'

/**
 * A listener that speaks just enough of the PostgreSQL protocol to REFUSE a
 * connection the way a real cluster does, so "the database system is starting
 * up" can be produced on demand, without a database and without Docker.
 *
 * `decide` sees each startup packet's `application_name` (pg sends it) and
 * returns the refusal to send, or `'hang'` to accept the socket and never
 * answer.
 */
export type Refusal = {
  readonly code: string
  readonly message: string
  /** Wait this long before answering the startup packet. */
  readonly delayMs?: number
  /** Accept the session first, and refuse its first STATEMENT instead. */
  readonly onStatement?: boolean
  /** Send the error and leave the socket open, as a peer that vanished does. */
  readonly keepOpen?: boolean
} | 'hang'

export const STARTING_UP: Refusal = { code: '57P03', message: 'the database system is starting up' }
/** An ANSWER: the server is up, and it says no. */
export const BAD_PASSWORD: Refusal = { code: '28P01', message: 'password authentication failed for user "u"' }
export const NO_SLOT_LEFT: Refusal = { code: '53300', message: 'sorry, too many clients already' }

function errorResponse(refusal: { code: string; message: string }): Buffer {
  const fields = ['SFATAL', 'VFATAL', `C${refusal.code}`, `M${refusal.message}`]
  const body = Buffer.concat([
    ...fields.map((field) => Buffer.concat([Buffer.from(field, 'utf8'), Buffer.alloc(1)])),
    Buffer.alloc(1),
  ])
  const head = Buffer.alloc(5)
  head.write('E', 0, 'ascii')
  head.writeInt32BE(body.length + 4, 1)
  return Buffer.concat([head, body])
}

/** AuthenticationOk, then ReadyForQuery (idle). */
const SESSION_READY = Buffer.from([0x52, 0, 0, 0, 8, 0, 0, 0, 0, 0x5a, 0, 0, 0, 5, 0x49])

/** The key/value pairs after the length and the protocol version. */
function applicationName(packet: Buffer): string {
  const words = packet.subarray(8).toString('utf8').split(String.fromCharCode(0))
  const at = words.indexOf('application_name')
  return at === -1 ? '' : words[at + 1]
}

export async function startRefusingCluster(decide: (application: string, nth: number) => Refusal): Promise<{
  readonly url: string
  /** The `application_name` of every connection so far, in order. */
  readonly connections: string[]
  /** Sockets on which the client has not sent its FIN yet. */
  openSockets(): number
  close(): Promise<void>
}> {
  const connections: string[] = []
  const sockets = new Set<Socket>()
  const unclosed = new Set<Socket>()
  // Half-open, or Node would answer the client's FIN by itself and no peer
  // here could ever go silent.
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    sockets.add(socket)
    unclosed.add(socket)
    socket.on('end', () => unclosed.delete(socket))
    socket.on('close', () => unclosed.delete(socket))
    socket.on('close', () => sockets.delete(socket))
    socket.on('error', () => undefined)
    socket.once('data', (packet) => {
      const application = applicationName(packet)
      connections.push(application)
      const refusal = decide(application, connections.length)
      if (refusal === 'hang') return
      const refuse = (): void => {
        if (socket.destroyed) return
        if (refusal.keepOpen) socket.write(errorResponse(refusal))
        else socket.end(errorResponse(refusal))
      }
      if (refusal.onStatement) {
        socket.write(SESSION_READY)
        socket.once('data', refuse)
      } else if (refusal.delayMs) {
        setTimeout(refuse, refusal.delayMs)
      } else {
        refuse()
      }
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address() as AddressInfo
  return {
    url: `postgres://u:p@127.0.0.1:${port}/d`,
    connections,
    openSockets: () => unclosed.size,
    close: async () => {
      for (const socket of sockets) socket.destroy()
      // Twice is fine: a test may take the cluster away before its cleanup does.
      await new Promise<void>((settle) => server.close(() => settle()))
    },
  }
}
