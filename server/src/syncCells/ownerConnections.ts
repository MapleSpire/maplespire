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

import http, { type ClientRequest, type Server } from 'node:http'
import https from 'node:https'
import type { TLSSocket } from 'node:tls'

/**
 * THE CONNECTIONS A CELL KEEPS OPEN TOWARDS THE OTHERS.
 *
 * Node accepts one connection per turn of its event loop, so a fresh connection
 * per relayed request limits a busy owner to a few requests per second whatever
 * they cost (measured). Kept connections remove that, and bring one
 * danger: the owner may close one at the instant a request leaves on it, and
 * nobody can say whether that request ran.
 *
 *  - NOTHING HERE, NOR IN NODE'S AGENT, SENDS A REQUEST TWICE. A request cut
 *    after it had a connection is one that may have run; `httpProxy.ts` says so.
 *  - The owner keeps an idle connection far longer than this side does
 *    ({@link keepRelayConnections}), so it is this side that closes it, except
 *    when the owner stops (`closeHttpServer`).
 *  - The number of requests in flight is bounded HERE and not by the agent's
 *    `maxSockets`: a request the agent queues cannot be cancelled before its
 *    turn, and could not be told from one that was sent.
 */

/** Writes must not make the reads wait: a merge can take seconds, a read has 5 s. */
export type RelayLane = 'read' | 'write'

export const OWNER_CONNECTION_LIMITS = {
  /** Requests in flight per owner; the next ones wait, unsent. A trade,
   * measured: the first ones each wait for their own connection
   * to be accepted, one per turn, so a read, which has 5 s, gets fewer; a higher
   * number serves faster an owner that waits (durability) rather than computes. */
  inFlight: { read: 32, write: 64 } as Readonly<Record<RelayLane, number>>,
  /** Under the 5 s a Node server keeps an idle connection by default: a cell of
   * the version before this one still has that default during a deployment. */
  idleMs: 4_000,
  /** A body still being read by its client this long after its headers no longer
   * counts as in flight: slow clients must not hold the others back. */
  bodyMs: 1_000,
}

/** How long a cell keeps a connection on which nothing arrives. A loop blocked
 * for longer than its idle limit runs the timer first and closes a connection
 * holding an unread request, so this is above the relay's longest deadline (45 s)
 * plus `idleMs`, not merely above `idleMs`. */
export const CELL_KEEP_ALIVE_MS = 65_000

/** Call it on the cell's HTTP server. */
export function keepRelayConnections(server: Server): void {
  server.keepAliveTimeout = CELL_KEEP_ALIVE_MS
}

interface Lane { inFlight: number; waiting: Set<() => void> }

export class OwnerConnections {
  private readonly limits: typeof OWNER_CONNECTION_LIMITS
  private readonly agents: { 'http:': http.Agent; 'https:': https.Agent }
  private readonly lanes = new Map<string, Lane>()

  constructor(limits: Partial<typeof OWNER_CONNECTION_LIMITS> = {}) {
    this.limits = { ...OWNER_CONNECTION_LIMITS, ...limits }
    // `timeout` closes a connection only while it is idle.
    const options = { keepAlive: true, timeout: this.limits.idleMs, maxFreeSockets: this.limits.inFlight.write }
    this.agents = { 'http:': new http.Agent(options), 'https:': new https.Agent(options) }
  }

  get bodyMs(): number { return this.limits.bodyMs }

  agentFor(target: URL): http.Agent {
    return target.protocol === 'https:' ? this.agents['https:'] : this.agents['http:']
  }

  /** Calls `start` when the lane has room: at once, or later, in order of arrival.
   * The function returned gives the place back, or leaves the queue without
   * having started; calling it again does nothing. `start` must not throw. */
  enter(target: URL, lane: RelayLane, start: () => void): () => void {
    const key = `${target.origin} ${lane}`
    let held = this.lanes.get(key)
    if (!held) this.lanes.set(key, held = { inFlight: 0, waiting: new Set() })
    const { waiting } = held
    const current = held
    const limit = this.limits.inFlight[lane]
    let started = false
    let left = false
    const begin = (): void => {
      started = true
      current.inFlight += 1
      start()
    }
    const leave = (): void => {
      if (left) return
      left = true
      if (started) current.inFlight -= 1
      else waiting.delete(begin)
      for (const next of waiting) {
        if (current.inFlight >= limit) break
        waiting.delete(next)
        next()
      }
      if (!current.inFlight && !waiting.size && this.lanes.get(key) === current) this.lanes.delete(key)
    }
    if (current.inFlight < limit) begin()
    else waiting.add(begin)
    return leave
  }

  /** Is a connection to this owner established right now? Then a request that
   * waits its turn is waiting for a busy owner, not for an absent one. */
  reaches(target: URL): boolean {
    const prefix = `${target.hostname}:${target.port || (target.protocol === 'https:' ? 443 : 80)}:`
    const { sockets, freeSockets } = this.agentFor(target)
    return [sockets, freeSockets].some((byName) => Object.entries(byName).some(([name, list]) => (
      name.startsWith(prefix) && list!.some((socket) => (
        !socket.connecting && !(socket as TLSSocket & { secureConnecting?: boolean }).secureConnecting && !socket.destroyed)))))
  }

  /** The cell is stopping: closes the idle connections, and keeps none from now
   * on. A request in flight ends normally. */
  stop(): void {
    for (const agent of Object.values(this.agents)) {
      agent.maxFreeSockets = 0
      for (const list of Object.values(agent.freeSockets)) for (const socket of [...list!]) socket.destroy()
    }
  }

  snapshot(): { open: number; idle: number; inFlight: number; waiting: number } {
    const count = (kind: 'sockets' | 'freeSockets') => Object.values(this.agents)
      .flatMap((agent) => Object.values(agent[kind])).reduce((sum, list) => sum + list!.length, 0)
    const lanes = [...this.lanes.values()]
    return {
      open: count('sockets'), idle: count('freeSockets'),
      inFlight: lanes.reduce((sum, lane) => sum + lane.inFlight, 0),
      waiting: lanes.reduce((sum, lane) => sum + lane.waiting.size, 0),
    }
  }
}

/** The process's own. */
export const ownerConnections = new OwnerConnections()

export interface OwnerExchange {
  /** Bytes may have reached the owner: from here a failure is not "not executed". */
  readonly sent: boolean
  /** The response needs no place any more (a stream, a body its client reads slowly). */
  release(): void
  /** Ends it, wherever it is. Its connection is closed, unless the answer was
   * already read whole. */
  destroy(): void
}

/**
 * One request to an owner, from the wait for a place to the end of the exchange.
 *
 * `create` builds the request, on the agent it is given, when its turn comes.
 * `onUnreachable` is called at most once, when no connection could be made
 * within `connectMs`: nothing was sent. While the owner is reached by others, the
 * wait for a place does not count, and the caller's own deadline bounds it.
 * `onClose` is called exactly once, when nothing is held any more.
 */
export function openOwnerExchange(options: {
  connections: OwnerConnections
  target: URL
  lane: RelayLane
  connectMs: number
  create: (agent: http.Agent) => ClientRequest
  onCreateError: (error: unknown) => void
  onUnreachable: () => void
  onClose: () => void
}): OwnerExchange {
  const { connections, target } = options
  let upstream: ClientRequest | null = null
  let sent = false
  let ended = false
  let waited = false
  let connectTimer: ReturnType<typeof setTimeout>

  const arm = (): void => {
    connectTimer = setTimeout(() => {
      // Never placed yet, or placed late: the owner answers others.
      if (connections.reaches(target) && (!upstream || waited)) {
        if (upstream) waited = false
        arm()
        return
      }
      options.onUnreachable()
    }, options.connectMs)
    connectTimer.unref?.()
  }
  const end = (): void => {
    if (ended) return
    ended = true
    clearTimeout(connectTimer)
    leave()
    options.onClose()
  }
  const start = (): void => {
    try {
      upstream = options.create(connections.agentFor(target))
    } catch (error) {
      // `enter` has not returned yet when the place was free at once.
      queueMicrotask(end)
      options.onCreateError(error)
      return
    }
    // The agent takes the connection back right after `close`: the next request
    // must find it there, or it would open another one.
    upstream.once('close', () => process.nextTick(end))
    upstream.once('socket', (socket) => {
      const connected = (): void => {
        sent = true
        clearTimeout(connectTimer)
      }
      if (!socket.connecting) connected()
      // Over TLS nothing is sent before the handshake ends.
      else socket.once(target.protocol === 'https:' ? 'secureConnect' : 'connect', connected)
    })
  }

  arm()
  const leave = connections.enter(target, options.lane, start)
  waited = !upstream
  return {
    get sent() { return sent },
    release: () => leave(),
    destroy: () => {
      if (upstream) upstream.destroy()
      else end()
    },
  }
}
