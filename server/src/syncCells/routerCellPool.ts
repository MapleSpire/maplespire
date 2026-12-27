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

import { lookup as lookupName, type LookupAddress } from 'node:dns'
import http, { type ClientRequest } from 'node:http'
import https from 'node:https'
import { isIP, type LookupFunction } from 'node:net'
import { setTimeout as pause } from 'node:timers/promises'
import { networkTimeout } from './networkTimeout.js'
import type { CellExitReason, CellPoolMetrics } from './routerHttpMetrics.js'
import { sanitizedCellId } from './ownership.js'

/**
 * THE CELLS THIS ROUTER KNOWS BY NAME which one answers a request that no workspace places, which one
 * no longer answers, and at which address.
 *
 * The list is configuration (`SYNC_ROUTER_CELLS`), never deduced from the owner
 * map: a standby holds no lease and serves global routes all the same, and a
 * lease is renewed by a thread of its own, so it does not prove that the HTTP
 * loop answers. WITHOUT A LIST THERE IS NO POOL: a global route gets a 503, at
 * the first request.
 *
 * Two probes per cell, each alone in flight, with a counter of its own:
 *  - `/api/ready` decides who serves a global route;
 *  - `/api/health` decides whether a cell is still alive. A cell that is not
 *    ready is not dead: every cell says 503 together when Redis or PostgreSQL
 *    is away, and their requests in progress must not be thrown away.
 */

/** `misses` in a row take a cell out of the pool. */
export const CELL_PROBES = { intervalMs: 1_000, timeoutMs: 1_000, misses: 3 }
/** Far above what either probe answers. */
const PROBE_BODY_BYTES = 65_536

export interface RouterCell {
  id: string
  /** An origin, as a cell advertises itself. */
  url: string
}

/** What the relay asks of the pool. */
export interface RouterCellPool {
  /** The next cell in turn, `exclude` (addresses) aside, or null. */
  pick(exclude: ReadonlySet<string>): string | null
  /** The first healthy cell in the order of the list, so that two refreshes of a
   * screen that describes one process compare. */
  first(exclude: ReadonlySet<string>): string | null
  /** `?cell=`: null for a name not in the list; a null `url` when another cell
   * answers under that name. Its health does not matter: a sick cell is the one
   * to ask. */
  named(id: string): { url: string | null } | null
  /** No connection could be made to this address: nothing was sent. `since`
   * (`performance.now()`) is when it was tried, up to 5 s ago. */
  unreached(url: string, since: number): void
  /** How a connection to this address finds its host. Undefined: as Node does. */
  lookupFor(url: string): LookupFunction | undefined
}

/** What `/api/health` probes prove about a cell. */
export interface CellLiveness {
  /** Successive probes that got NO HTTP answer. 0 proves nothing: any status,
   * a 503 included, is an answer, a cell not in the list is not probed, and a
   * refused connection is not counted. A cell that stops closes its port first,
   * then finishes its requests; one that was killed closed theirs itself. */
  failedProbes(advertiseUrl: string): number
}

function originOf(url: string): string | null {
  try { return new URL(url).origin } catch { return null }
}

/** `id=url,id=url`. Refused as a whole when any of it is wrong: a cell left out
 * in silence would be a cell nobody watches. */
export function parseRouterCells(raw: string | undefined): RouterCell[] {
  if (!raw?.trim()) return []
  const cells = raw.split(',').map((entry): RouterCell => {
    const [, name = '', address = ''] = /^([^=]*)=(.*)$/.exec(entry.trim()) ?? []
    const id = sanitizedCellId(name.trim())
    let url: URL
    try { url = new URL(address.trim()) } catch { throw new Error(`SYNC_ROUTER_CELLS: expected id=url, got "${name}"`) }
    if (!id || !['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash || url.pathname !== '/') {
      throw new Error(`SYNC_ROUTER_CELLS: "${name}" must be a cell id and an http(s) scheme, host and port only`)
    }
    return { id, url: url.origin }
  })
  for (const key of ['id', 'url'] as const) {
    if (new Set(cells.map((cell) => cell[key])).size !== cells.length) throw new Error(`SYNC_ROUTER_CELLS: the same ${key} twice`)
  }
  return cells
}

type Resolve = (host: string) => Promise<LookupAddress[]>

const resolveName: Resolve = (host) => new Promise((resolve, reject) => {
  lookupName(host, { all: true }, (error, addresses) => { if (error) reject(error); else resolve(addresses) })
})

/** One resolution per name at a time. It cannot be cancelled and holds a libuv
 * thread to its end, 4 to 13 s for a stopped container
 * (measured): whoever stops waiting leaves it to the
 * next one, and a name that is gone holds one thread, not all of them. */
class Names {
  private readonly flights = new Map<string, Promise<LookupAddress[]>>()

  constructor(private readonly read: Resolve) {}

  resolve(host: string): Promise<LookupAddress[]> {
    const existing = this.flights.get(host)
    if (existing) return existing
    const flight = Promise.resolve().then(() => this.read(host)).finally(() => { this.flights.delete(host) })
    this.flights.set(host, flight)
    return flight
  }
}

interface Answer {
  /** Null: no HTTP answer. */
  status: number | null
  /** Who says it is. Null when it does not say, or not in time. */
  cellId: string | null
  address: LookupAddress | null
  /** The name gave nothing in time: the address learned before was asked. */
  byLearned: boolean
  /** An address was known and gave no connection. */
  unreached: boolean
  /** Its host said that nobody listens there. */
  portClosed: boolean
}

interface CellState extends RouterCell {
  ready: boolean
  readyMisses: number
  healthMisses: number
  /** Start of the last health probe that was answered. */
  answeredAt: number
  /** Start of the last probe that this cell itself answered. */
  provenAt: number
  /** Last connection that could not be made: an older success proves nothing. */
  unreachedAt: number
  /** The other id that answers under this name. */
  stranger: string | null
  /** Where this cell, and no other, last answered. */
  learned: LookupAddress | null
  exits: Record<CellExitReason, number>
  returns: number
}

export class CellPool implements RouterCellPool, CellLiveness {
  private readonly cells: CellState[]
  private readonly byOrigin: Map<string, CellState>
  private readonly names: Names
  private readonly intervalMs: number
  private readonly timeoutMs: number
  private readonly unlisted = new Set<string>()
  private readonly stopping = new AbortController()
  private loops: Promise<unknown> | null = null
  private turn = 0

  constructor(cells: readonly RouterCell[], private readonly options: {
    log: (event: string, fields: Record<string, unknown>) => void
    intervalMs?: number
    timeoutMs?: number
    resolve?: Resolve
  }) {
    // Served until shown otherwise: a router that starts must not refuse for the
    // time of its first probes.
    this.cells = cells.map((cell) => ({
      ...cell, ready: true, readyMisses: 0, healthMisses: 0, answeredAt: -Infinity, provenAt: -Infinity, unreachedAt: -Infinity, stranger: null, learned: null,
      exits: { unreachable: 0, probes: 0, identity: 0 }, returns: 0,
    }))
    this.byOrigin = new Map(this.cells.map((cell) => [cell.url, cell]))
    this.names = new Names(options.resolve ?? resolveName)
    this.intervalMs = options.intervalMs ?? CELL_PROBES.intervalMs
    this.timeoutMs = options.timeoutMs ?? CELL_PROBES.timeoutMs
  }

  // -------------------------------------------------------------- choosing

  pick(exclude: ReadonlySet<string>): string | null {
    const candidates = this.serving(exclude)
    if (candidates.length === 0) return null
    this.turn = (this.turn + 1) % Number.MAX_SAFE_INTEGER
    return candidates[this.turn % candidates.length]!.url
  }

  first(exclude: ReadonlySet<string>): string | null {
    return this.serving(exclude)[0]?.url ?? null
  }

  named(id: string): { url: string | null } | null {
    const cell = this.cells.find((candidate) => candidate.id === id)
    return cell ? { url: cell.stranger === null ? cell.url : null } : null
  }

  /** The cells that are ready. When NONE is, those that answer at all: a fault
   * common to every probe must not cut the service by itself. */
  private serving(exclude: ReadonlySet<string>): CellState[] {
    const ready = this.cells.filter((cell) => cell.ready)
    const serving = ready.length > 0 ? ready
      : this.cells.filter((cell) => cell.healthMisses === 0 && cell.answeredAt > cell.unreachedAt)
    const excluded = new Set([...exclude].map(originOf))
    return serving.filter((cell) => !excluded.has(cell.url))
  }

  private cellAt(url: string): CellState | undefined {
    const origin = originOf(url)
    return origin === null ? undefined : this.byOrigin.get(origin)
  }

  failedProbes(advertiseUrl: string): number { return this.cellAt(advertiseUrl)?.healthMisses ?? 0 }

  unreached(url: string, since: number): void {
    const cell = this.cellAt(url)
    if (cell) this.connectionFailed(cell, since)
  }

  private connectionFailed(cell: CellState, since: number): void {
    // It came back while that connection was tried, perhaps elsewhere.
    if (since < cell.provenAt) return
    cell.learned = null
    cell.unreachedAt = performance.now()
    this.out(cell, { reason: 'unreachable' })
  }

  private out(cell: CellState, why: { reason: CellExitReason; found?: string }): void {
    if (!cell.ready) return
    cell.ready = false
    cell.exits[why.reason] += 1
    this.options.log('cell_out', { cell: cell.id, ...why })
  }

  // ------------------------------------------------------------- addresses

  /** The learned address of a listed cell. Otherwise its name, resolved once for
   * all those who wait for it. */
  lookupFor(url: string): LookupFunction | undefined {
    if (this.cells.length === 0) return undefined
    const cell = this.cellAt(url)
    if (!cell && !this.unlisted.has(url)) {
      this.unlisted.add(url)
      this.options.log('cell_unlisted', { url })
    }
    return (hostname, options, done) => {
      const found = cell?.learned ? Promise.resolve([cell.learned]) : this.names.resolve(hostname)
      found.then((addresses) => giveAddresses(addresses, options, done), (error: NodeJS.ErrnoException) => done(error, '', 0))
    }
  }

  // ---------------------------------------------------------------- probes

  start(): void {
    this.loops ??= Promise.all(this.cells.flatMap((cell) => [
      this.repeat(cell, '/api/ready', (answer, startedAt) => this.judgeReady(cell, answer, startedAt)),
      this.repeat(cell, '/api/health', (answer, startedAt) => this.judgeHealth(cell, answer, startedAt)),
    ]))
  }

  /** The next one starts an interval after the start of this one, or as soon as
   * this one ends: never two of a kind at once. */
  private async repeat(cell: CellState, path: string, judge: (answer: Answer, startedAt: number) => void): Promise<void> {
    const { signal } = this.stopping
    while (!signal.aborted) {
      const startedAt = performance.now()
      const answer = await this.ask(cell, path)
      if (signal.aborted) return
      this.learn(cell, answer, startedAt)
      judge(answer, startedAt)
      await pause(Math.max(0, startedAt + this.intervalMs - performance.now()), undefined, { signal, ref: false }).catch(() => undefined)
    }
  }

  private learn(cell: CellState, answer: Answer, startedAt: number): void {
    if (answer.unreached) this.connectionFailed(cell, startedAt)
    if (answer.cellId === null) return
    if (answer.cellId === cell.id) {
      cell.stranger = null
      cell.provenAt = Math.max(cell.provenAt, startedAt)
      if (startedAt > cell.unreachedAt) cell.learned = answer.address
    } else if (answer.byLearned) {
      // The address went to another cell, and the name of this one is gone.
      cell.learned = null
    } else cell.stranger = answer.cellId
  }

  private judgeReady(cell: CellState, answer: Answer, startedAt: number): void {
    if (answer.status === 200 && answer.cellId === cell.id) {
      if (startedAt < cell.unreachedAt) return
      cell.readyMisses = 0
      if (cell.ready) return
      cell.ready = true
      cell.returns += 1
      this.options.log('cell_back', { cell: cell.id })
      return
    }
    cell.readyMisses += 1
    if (cell.readyMisses < CELL_PROBES.misses) return
    this.out(cell, cell.stranger === null ? { reason: 'probes' } : { reason: 'identity', found: cell.stranger })
  }

  /** Whoever answers under the cell's NAME is an answer: an id misspelled in the
   * list must not condemn a cell that works. At an address learned before, it
   * proves that the cell is no longer there. */
  private judgeHealth(cell: CellState, answer: Answer, startedAt: number): void {
    if (answer.status !== null && !(answer.byLearned && answer.cellId !== cell.id)) {
      cell.healthMisses = 0
      cell.answeredAt = startedAt
    } else if (!answer.portClosed) cell.healthMisses += 1
  }

  /** One question, over within the timeout, a stall of this process aside. Never rejects. */
  private ask(cell: CellState, path: string): Promise<Answer> {
    const target = new URL(path, cell.url)
    const host = target.hostname.replace(/^\[|\]$/g, '')
    const secure = target.protocol === 'https:'
    const answer: Answer = { status: null, cellId: null, address: null, byLearned: false, unreached: false, portClosed: false }
    return new Promise((resolve) => {
      let addressed = isIP(host) !== 0
      let connected = false
      let timedOut = false
      let nameTimer: ReturnType<typeof setTimeout> | undefined
      /** The NAME first, always: a cell recreated elsewhere is found by it. The
       * learned address only when the name gives nothing in half the time, so
       * that a name server in trouble does not condemn cells that answer. */
      const lookup: LookupFunction = (hostname, options, done) => {
        let given = false
        const give = (addresses: LookupAddress[]) => {
          if (given) return
          given = true
          clearTimeout(nameTimer)
          addressed = true
          giveAddresses(addresses, options, done)
        }
        const giveLearned = (): boolean => {
          if (given || !cell.learned) return given
          answer.byLearned = true
          give([cell.learned])
          return true
        }
        nameTimer = setTimeout(giveLearned, this.timeoutMs / 2)
        this.names.resolve(hostname).then(give, (error: NodeJS.ErrnoException) => {
          if (!giveLearned()) { given = true; done(error, '', 0) }
        })
      }
      const request: ClientRequest = (secure ? https : http).get(target, { agent: false, lookup, headers: { connection: 'close' } })
      const timer = networkTimeout(this.timeoutMs, () => { timedOut = true; request.destroy() })
      const abort = () => { request.destroy() }
      this.stopping.signal.addEventListener('abort', abort, { once: true })
      request.on('socket', (socket) => socket.once(secure ? 'secureConnect' : 'connect', () => { connected = true }))
      request.on('error', (error) => {
        answer.unreached = addressed && !connected && !timedOut && !this.stopping.signal.aborted
        // One error per address when the name gave several.
        const errors = error instanceof AggregateError ? error.errors as NodeJS.ErrnoException[] : [error as NodeJS.ErrnoException]
        answer.portClosed = errors.every(({ code }) => code === 'ECONNREFUSED')
      })
      // Always last, whatever ended it.
      request.on('close', () => {
        timer.clear()
        clearTimeout(nameTimer)
        this.stopping.signal.removeEventListener('abort', abort)
        resolve(answer)
      })
      request.on('response', (response) => {
        answer.status = response.statusCode ?? null
        const { remoteAddress, remoteFamily } = response.socket
        if (remoteAddress) answer.address = { address: remoteAddress, family: remoteFamily === 'IPv6' ? 6 : 4 }
        const chunks: Buffer[] = []
        let size = 0
        response.on('error', () => undefined)
        response.on('data', (chunk: Buffer) => {
          size += chunk.length
          if (size > PROBE_BODY_BYTES) request.destroy()
          else chunks.push(chunk)
        })
        response.on('end', () => { answer.cellId = cellIdIn(Buffer.concat(chunks)) })
      })
    })
  }

  snapshot(): Array<{ id: string; ready: boolean; readyMisses: number; healthMisses: number; address: string | null }> {
    return this.cells.map(({ id, ready, readyMisses, healthMisses, learned }) => (
      { id, ready, readyMisses, healthMisses, address: learned?.address ?? null }))
  }

  metrics(): CellPoolMetrics {
    return {
      cells: this.cells.map(({ id, url, ready, exits, returns }) => ({ id, url, ready, exits: { ...exits }, returns })),
      unlistedOwners: this.unlisted.size,
    }
  }

  /** Ends the probes in flight. A name being resolved cannot be, and holds nothing here. */
  async stop(): Promise<void> {
    this.stopping.abort()
    await this.loops
  }
}

function giveAddresses(addresses: LookupAddress[], options: { all?: boolean }, done: Parameters<LookupFunction>[2]): void {
  if (options.all) done(null, addresses)
  else done(null, addresses[0]!.address, addresses[0]!.family)
}

function cellIdIn(body: Buffer): string | null {
  try {
    const { cellId } = JSON.parse(body.toString('utf8')) as { cellId?: unknown }
    return typeof cellId === 'string' ? cellId : null
  } catch { return null }
}
