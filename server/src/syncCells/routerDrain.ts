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

import type { Server } from 'node:http'
import { Server as NetServer } from 'node:net'
import { setTimeout as pause } from 'node:timers/promises'
import type { OwnerAwareWsUpgradeHandler } from './ownerAwareWsRouter.js'
import type { RouterHttpHandler } from './routerHttpProxy.js'

export const ROUTER_DRAIN = {
  /** The tunnels are closed over this long: their browsers all come back. */
  tunnelsMs: 1_000,
  /** For the requests in progress to finish. */
  requestsMs: 20_000,
  /** No request in progress for this long: what is still open is not one. */
  quietMs: 1_000,
  /** From the last cut to the end of every connection. Longer than a refusal
   * waits for its upload (`ROUTER_HTTP_LIMITS.lingerMs`). */
  closeMs: 3_000,
  /** The whole stop, announcement aside. The grace period of every manifest is
   * longer (`routerDeployment.test.ts`). */
  forcedExitMs: 30_000,
}
const POLL_MS = 50
const ignore = () => undefined

/**
 * THE ROUTER LEAVES: it closes
 * its port, sends the browsers elsewhere, lets the requests in progress finish,
 * then tells the truth to those that did not. Everything a request needs (the
 * directory, the owner map, Redis, the pool of cells) must outlive this call.
 *
 * `announceMs`: how long the port stays open while `/api/ready` already says
 * 503, for whoever routes by it. `signal` ends the wait for the
 * requests, not the closing of the tunnels and connections.
 */
export async function drainRouter(options: {
  server: Server
  http: Pick<RouterHttpHandler, 'drain' | 'stop' | 'snapshot'>
  upgrades: Pick<OwnerAwareWsUpgradeHandler, 'drain'>
  announceMs: number
  signal: AbortSignal
  log: (event: string, fields: Record<string, unknown>) => void
  limits?: Partial<typeof ROUTER_DRAIN>
}): Promise<void> {
  const { server, http, signal } = options
  const limits = { ...ROUTER_DRAIN, ...options.limits }
  if (options.announceMs > 0) await pause(options.announceMs, undefined, { signal }).catch(ignore)

  const from = performance.now()
  let closed = false
  const serverClosed = new Promise<void>((resolve) => {
    // Not `server.close`: it begins with a `closeIdleConnections`, see below.
    NetServer.prototype.close.call(server, () => { closed = true; resolve() })
  })
  http.drain()
  const tunnelsClosed = options.upgrades.drain(limits.tunnelsMs)
  tunnelsClosed.catch(ignore)

  let busyAt = from
  while (!closed && !signal.aborted && performance.now() - from < limits.requestsMs) {
    if (http.snapshot().exchanges > 0) busyAt = performance.now()
    else {
      // A connection kept open between two requests would hold the server. Only
      // now: Node calls idle one whose answer has ended and is still being sent.
      server.closeIdleConnections()
      if (performance.now() - busyAt >= limits.quietMs) break
    }
    await pause(POLL_MS, undefined, { signal }).catch(ignore)
  }
  const cut = http.snapshot().exchanges
  // Answers every request left, at once; what it returns is the end of the SQL
  // reads, which the caller joins by calling it again.
  http.stop().catch(ignore)
  const closing = setTimeout(() => server.closeAllConnections(), limits.closeMs)
  try {
    // A socket that refused its upgrade is no HTTP connection any more, and only
    // its client can end it: the process does not wait for that.
    await Promise.race([serverClosed, pause(limits.closeMs + POLL_MS)])
    await tunnelsClosed
  } finally { clearTimeout(closing) }
  options.log('drained', { cut, elapsedMs: Math.round(performance.now() - from) })
}
