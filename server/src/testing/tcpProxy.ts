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

import net, { type AddressInfo } from 'node:net'

interface Link { client: net.Socket; upstream: net.Socket; sent: string; stalled: boolean }

export interface TcpProxy {
  /** The same database URL, through the proxy. */
  url: string
  /** Resets every connection and every new one, until `allow()`. */
  refuse(): void
  allow(): void
  /** Both sockets of each connection that has sent `text` stay open, and
   * nothing the server says on it arrives any more: a half-open peer. Returns
   * how many connections that was. */
  silence(text: string): number
  /** From now on, a connection that sends `text` is silenced at that moment,
   * before the server's answer. null ends it for connections to come. */
  silenceOn(text: string | null): void
  /** How many chunks sent by the client contained `text`, over every
   * connection: statements counted outside the process under test. */
  sent(text: string): number
  stop(): Promise<void>
}

/** A TCP proxy in front of PostgreSQL, for faults no client library can fake. */
export async function createTcpProxy(databaseUrl: string): Promise<TcpProxy> {
  const target = new URL(databaseUrl)
  const links = new Set<Link>()
  const chunks: string[] = []
  let refusing = false
  let trap: string | null = null
  const server = net.createServer((client) => {
    client.on('error', () => client.destroy())
    if (refusing) { client.resetAndDestroy(); return }
    const upstream = net.connect(Number(target.port || 5432), target.hostname)
    const link: Link = { client, upstream, sent: '', stalled: false }
    links.add(link)
    upstream.on('error', () => client.destroy())
    client.on('data', (chunk) => {
      const text = chunk.toString('latin1')
      link.sent += text
      chunks.push(text)
      if (trap !== null && text.includes(trap)) link.stalled = true
      upstream.write(chunk)
    })
    upstream.on('data', (chunk) => { if (!link.stalled) client.write(chunk) })
    client.on('close', () => { links.delete(link); upstream.destroy() })
    upstream.on('close', () => { if (!link.stalled) client.destroy() })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const proxied = new URL(databaseUrl)
  proxied.hostname = '127.0.0.1'
  proxied.port = String((server.address() as AddressInfo).port)
  const reset = () => { for (const link of links) { link.client.resetAndDestroy(); link.upstream.destroy() } }
  return {
    url: proxied.toString(),
    refuse() { refusing = true; reset() },
    allow() { refusing = false },
    silence(text) {
      const matching = [...links].filter((link) => link.sent.includes(text))
      for (const link of matching) link.stalled = true
      return matching.length
    },
    silenceOn(text) { trap = text },
    sent: (text) => chunks.filter((chunk) => chunk.includes(text)).length,
    stop() {
      reset()
      return new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}
