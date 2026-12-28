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

import http, { type ClientRequest, type IncomingMessage, type ServerResponse } from 'node:http'
import https from 'node:https'
import type { WorkspaceKey } from '../rbac/docScope.js'
import { CellPermits } from './cellPermits.js'
import type { DraftParentLookup } from './draftParentLookup.js'
import { SYNC_HTTP_ROUTE_HEADER } from './httpProxy.js'
import { networkTimeout } from './networkTimeout.js'
import type { SyncCellOwnerRoute } from './ownership.js'
import type { CellLiveness, RouterCellPool } from './routerCellPool.js'
import { REQUEST_KINDS, RouterHttpCounters, type LostCause, type RequestKind, type RequestOutcome, type RouterHttpMetrics } from './routerHttpMetrics.js'
import {
  inboundBody,
  isMcpRequest,
  isReadableJson,
  parseJsonBody,
  planRequest,
  requestedCell,
  requestedWorkspace,
  requestHeaders,
  responseHeaders,
  type InboundBody,
  type RouterHttpPlan,
} from './routerHttpPlan.js'
import { RouterHttpWatch } from './routerHttpWatch.js'
import type { ParsedWorkspaceHttpRoute } from './workspaceHttpRoute.js'

/**
 * THE ROUTER'S HTTP RELAY.
 *
 * It places a request, forwards it as a stream and tells the client the truth
 * when a cell fails. It authorizes nothing and refuses nothing a cell could
 * answer: a workspace it cannot place goes to any cell, which authenticates
 * first.
 *
 * ## What "not sent" rests on
 *
 * Nothing is written to the cell before its connection is established. So a
 * failure before that instant is a request that certainly did not run, and
 * after it every failure is treated as one that may have.
 *
 * ## Who gives resources back
 *
 * One `Exchange` per request, from arrival to the close of the client's
 * response or of its connection. `close()` ends it and may run twice; `fail()`
 * lets go of the cell before that. A permit follows the cell's socket: headers
 * received or socket closed.
 */

export const ROUTER_HTTP_LIMITS = {
  connectMs: 2_000,
  /** Since ARRIVAL, second try included; under nginx's 60 s. */
  headersMs: 55_000,
  /** `/mcp` sends its headers when the tool ends. */
  mcpHeadersMs: 600_000,
  bodyMs: 30_000,
  /** To find the workspace, then again to find its owner. */
  placeMs: 5_000,
  /** A second try starts within this delay of arrival, or not at all. */
  retryWindowMs: 5_000,
  /** Held in memory, for the routes whose workspace is named in the body. Lower
   *  than what nginx and the cells accept (50 MB): the others are streamed. */
  bodyBytes: 1_048_576,
  waitingPerCell: 256,
  /** How long a refusal waits for the rest of the upload it refuses. */
  lingerMs: 2_000,
}
/** As for a refused upgrade: PostgreSQL being down must not eat the retry window. */
const PLACEMENT_REFRESH_WAIT_MS = 1_000
const UNAVAILABLE = 'workspace owner unavailable'

export interface RouterHttpOptions {
  directory: {
    resolve(requested: WorkspaceKey): WorkspaceKey | null | Promise<WorkspaceKey | null>
    draftParent(landscapeId: string, draftId: string): string | null
    reread(landscapeId: string): Promise<void>
  }
  draftParents: DraftParentLookup
  partitionOf: (workspace: WorkspaceKey) => number
  /** The resident map; `undefined` when it is too old to prove anything. */
  sampleOwner: (partition: number) => SyncCellOwnerRoute | null | undefined
  /** Redis itself. */
  freshOwner: (partition: number) => Promise<SyncCellOwnerRoute | null>
  /** Never rejects. */
  refreshPlacement: () => Promise<void>
  pool: RouterCellPool
  liveness: CellLiveness
  log: (event: string, fields: Record<string, unknown>) => void
  onError: (error: unknown) => void
  limits?: Partial<typeof ROUTER_HTTP_LIMITS>
  watchIntervalMs?: number
}

export interface RouterHttpSnapshot {
  exchanges: number
  waitingHeaders: Record<string, number>
  watched: number
}

export type RouterHttpHandler = ((request: IncomingMessage, response: ServerResponse) => void) & {
  /** Before `stop`: ends the event streams, whose clients come back by themselves,
   * and lets every other request finish. Those that still arrive are served, and
   * their connection is closed after the answer. */
  drain(): void
  /** Ends every exchange. An upload already answered keeps its connection until it
   * ends: closing those is the server's to do. */
  stop(): Promise<void>
  snapshot(): RouterHttpSnapshot
  metrics(): RouterHttpMetrics
}

interface Destination {
  url: string
  /** Null when the pool chose it: no owner to follow. */
  owner: { cellId: string; workspace: WorkspaceKey } | null
  /** Placed on its owner, and says so to the cell. */
  routed: boolean
}

/** How one attempt ended. `answered`: the client has its response, whatever it is. */
type Attempt = 'answered' | 'unreached' | 'refused' | 'full'

/** The exchange ended (client gone, deadline, stop) while something was awaited. */
class ExchangeClosedError extends Error {}
class StepTimeoutError extends Error {}
class BodyTooLargeError extends Error {}

const ignore = () => {}

class Exchange {
  readonly arrivedAt = performance.now()
  /** Bytes may have reached a cell: from here a failure is not "not executed". */
  sent = false
  private outcome: RequestOutcome = 'client_gone'
  private closed = false
  private responding = false
  private readonly gone = new AbortController()
  private deadline: ReturnType<typeof setTimeout> | null = null
  private upstream: ClientRequest | null = null
  private unwatch: (() => void) | null = null
  private endStream: (() => void) | null = null
  /** `endStream` ends an event stream, not the wait for the rest of an upload. */
  private streaming = false

  constructor(
    readonly request: IncomingMessage,
    readonly response: ServerResponse,
    readonly plan: RouterHttpPlan,
    private readonly context: { watch: RouterHttpWatch; log: RouterHttpOptions['log']; lingerMs: number; counters: RouterHttpCounters; onClose: () => void },
  ) {
    request.on('error', ignore)
    response.on('error', ignore)
    // After the last byte, or when the client leaves.
    response.on('close', this.close)
    // Node emits no `close` on a response still queued behind another one of the
    // same connection (pipelining) when that connection goes.
    request.socket.on('close', this.close)
  }

  get over(): boolean { return this.closed || this.responding }

  armDeadline(milliseconds: number): void {
    this.deadline = setTimeout(() => {
      if (this.sent) this.lost('deadline')
      else this.fail(503, { error: UNAVAILABLE, retryable: true })
    }, milliseconds)
  }

  /** Await `work` for at most `milliseconds`, and not past the exchange. The
   * work itself is not cancelled: whoever owns it bounds it. */
  async within<T>(milliseconds: number, work: T | Promise<T>): Promise<T> {
    // Whatever stops the waiting, a later failure of `work` is nobody's: left
    // unhandled it would end the process.
    if (work instanceof Promise) work.catch(ignore)
    if (this.over) throw new ExchangeClosedError()
    let timer: ReturnType<typeof setTimeout> | undefined
    let onGone = ignore
    try {
      return await Promise.race([work, new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new StepTimeoutError()), Math.max(0, milliseconds))
        onGone = () => reject(new ExchangeClosedError())
        this.gone.signal.addEventListener('abort', onGone, { once: true })
      })])
    } finally {
      clearTimeout(timer)
      this.gone.signal.removeEventListener('abort', onGone)
    }
  }

  /** The request in flight, so that `close` can end it. */
  use(upstream: ClientRequest): void { this.upstream = upstream }

  watch(kind: 'read' | 'stream', destination: Destination, end: () => void): void {
    this.unfollow()
    this.unwatch = this.context.watch.add({
      kind, url: destination.url, end,
      workspace: destination.owner?.workspace ?? null, cellId: destination.owner?.cellId ?? null,
    })
  }

  unfollow(): void {
    this.unwatch?.()
    this.unwatch = null
  }

  /** The cell ran nothing: this request is unsent again. */
  unsent(): void {
    this.sent = false
    this.upstream = null
    this.unfollow()
  }

  /** What is counted is the last word when the exchange ends. */
  relayed(outcome: 'answered' | 'cut'): void { this.outcome = outcome }

  /** The cell's headers are here: from now on only its body decides. */
  respond(endStream: (() => void) | null): void {
    this.responding = true
    this.endStream = endStream
    this.streaming = endStream !== null
    if (this.deadline) clearTimeout(this.deadline)
    this.deadline = null
    this.unfollow()
  }

  /** Sent, and no answer will come. */
  lost(cause: LostCause): void {
    if (this.over) return
    this.context.counters.answerLost(cause)
    const replayable = this.plan.entry?.replayable ?? false
    // The route's pattern, never the target: a path can carry a token.
    this.context.log('http_answer_lost', { cause, method: this.request.method, route: this.plan.entry?.path ?? null, replayable })
    if (replayable) this.fail(503, { error: 'the answer was lost', retryable: true })
    else this.fail(cause === 'deadline' ? 504 : 502, { error: 'the answer was lost', retryable: false, outcome: 'unknown' })
    this.outcome = 'lost'
  }

  fail(status: number, body: Record<string, unknown>): void {
    if (this.over) return
    this.outcome = status === 503 ? 'unavailable' : 'refused'
    this.respond(null)
    const text = JSON.stringify(body)
    const headers: http.OutgoingHttpHeaders = { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) }
    if (status === 503) headers['retry-after'] = '1'
    // The phrase is explicit: a `writeHead` that threw on the cell's keeps it.
    this.response.writeHead(status, http.STATUS_CODES[status], headers)
    this.response.write(text)
    this.finish()
  }

  /** The answer is written: end it, after the rest of the upload it did not wait
   * for. Closing a connection with unread bytes resets it, and the client may
   * lose an answer that was whole on the wire; left unread, they would block its
   * next request. */
  finish(): void {
    const end = () => { this.response.end() }
    this.release()
    if (this.request.complete) { end(); return }
    this.endStream = end
    this.streaming = false
    this.request.once('end', end)
    this.deadline = setTimeout(end, this.context.lingerMs)
    this.request.resume()
  }

  drain(): void {
    // Says `connection: close`, unless the headers have left.
    this.response.shouldKeepAlive = false
    if (this.streaming) this.endStream?.()
  }

  stop(): void {
    this.response.shouldKeepAlive = false
    if (this.closed) return
    if (!this.responding) {
      if (this.sent) this.lost('cut')
      else this.fail(503, { error: 'router stopping', retryable: true })
    } else if (this.endStream) this.endStream()
    // Whole already, or a relayed answer: that one is cut.
    else if (!this.response.writableEnded) { this.relayed('cut'); this.response.destroy() }
  }

  /** What is held towards the cells. */
  private release(): void {
    this.gone.abort()
    const upstream = this.upstream
    this.upstream = null
    if (upstream) {
      this.request.unpipe(upstream)
      upstream.destroy()
    }
  }

  readonly close = (): void => {
    if (this.closed) return
    this.closed = true
    this.request.socket.off('close', this.close)
    if (this.deadline) clearTimeout(this.deadline)
    this.unfollow()
    this.release()
    this.context.counters.ended(kindOf(this.plan), this.outcome)
    this.context.onClose()
  }
}

const kindOf = ({ entry }: RouterHttpPlan): RequestKind => REQUEST_KINDS.find((kind) => kind === entry?.class) ?? 'unknown'

/** Reads at most `limit` bytes. The listeners leave with it, whoever ends first. */
function readBody(request: IncomingMessage, limit: number): { body: Promise<Buffer>; cancel: () => void } {
  let cancel = ignore
  const body = new Promise<Buffer>((resolve, reject) => {
    if (Number(request.headers['content-length'] ?? 0) > limit) { reject(new BodyTooLargeError()); return }
    const chunks: Buffer[] = []
    let size = 0
    const onData = (chunk: Buffer) => {
      size += chunk.length
      if (size > limit) { cancel(); reject(new BodyTooLargeError()) } else chunks.push(chunk)
    }
    const onEnd = () => { const whole = Buffer.concat(chunks, size); cancel(); resolve(whole) }
    cancel = () => {
      request.off('data', onData)
      request.off('end', onEnd)
      chunks.length = 0
    }
    request.on('data', onData)
    request.on('end', onEnd)
  })
  return { body, cancel: () => cancel() }
}

function cellAddress(url: string): URL | null {
  try {
    const address = new URL(url)
    return address.protocol === 'http:' || address.protocol === 'https:' ? address : null
  } catch { return null }
}

export function createRouterHttpHandler(options: RouterHttpOptions): RouterHttpHandler {
  const limits = { ...ROUTER_HTTP_LIMITS, ...options.limits }
  const permits = new CellPermits(limits.waitingPerCell)
  const counters = new RouterHttpCounters()
  const exchanges = new Set<Exchange>()
  const watch = new RouterHttpWatch({ ...options, intervalMs: options.watchIntervalMs })
  let draining = false
  let stopped = false

  // ------------------------------------------------------------- placement

  async function locate(parsed: ParsedWorkspaceHttpRoute): Promise<WorkspaceKey | null> {
    switch (parsed.kind) {
      case 'workspace':
        return options.directory.resolve(parsed.workspace)
      case 'unrelayed':
        return parsed.workspace && options.directory.resolve(parsed.workspace)
      case 'needs-landscape-default':
        return options.directory.resolve({ landscapeId: parsed.landscapeId, versionId: 'current' })
      case 'needs-lookup': {
        const { landscapeId, draftId } = parsed
        const held = options.directory.draftParent(landscapeId, draftId)
        if (held) return options.directory.resolve({ landscapeId, versionId: held })
        const placement = await options.draftParents.resolve(landscapeId, draftId)
        return placement.kind === 'workspace' ? options.directory.resolve(placement.workspace) : null
      }
      default:
        return null
    }
  }

  const unplaced = (url: string | null): Destination | null => (url === null ? null : { url, owner: null, routed: false })
  const fromPool = ({ plan }: Exchange, exclude: ReadonlySet<string>): Destination | null => (
    unplaced(plan.perProcess ? options.pool.first(exclude) : options.pool.pick(exclude)))

  /** The destination, or null when there is none. Throws when placement itself
   * is unavailable. */
  async function place(
    exchange: Exchange,
    parsed: ParsedWorkspaceHttpRoute,
    ownerOf: (partition: number) => SyncCellOwnerRoute | null | Promise<SyncCellOwnerRoute | null>,
    exclude: ReadonlySet<string>,
  ): Promise<Destination | null> {
    const { mixed } = exchange.plan
    try {
      const workspace = await exchange.within(limits.placeMs, locate(parsed))
      // Unknown and inactive look the same here, and a cell must authenticate
      // before anyone is told which.
      if (!workspace) return fromPool(exchange, exclude)
      const owner = await exchange.within(limits.placeMs, ownerOf(options.partitionOf(workspace)))
      if (owner?.advertiseUrl && !exclude.has(owner.advertiseUrl)) {
        return { url: owner.advertiseUrl, owner: { cellId: owner.cellId, workspace }, routed: !mixed }
      }
    } catch (error) {
      if (error instanceof ExchangeClosedError || !mixed) throw error
      options.onError(error)
    }
    // Its workspace is only a hint: every tool call is relayed on its own.
    return mixed ? fromPool(exchange, exclude) : null
  }

  /** A different destination, read afresh, within the retry window. */
  async function placeAgain(
    exchange: Exchange,
    parsed: ParsedWorkspaceHttpRoute,
    first: Destination,
    outcome: Attempt,
  ): Promise<Destination | null> {
    const left = () => exchange.arrivedAt + limits.retryWindowMs - performance.now()
    if (left() <= 0) return null
    const exclude = new Set([first.url])
    if (!first.owner) return fromPool(exchange, exclude)
    if (outcome === 'full') return first.routed ? null : fromPool(exchange, exclude)
    if (outcome === 'refused') {
      // The partition may have moved, or the landscape's default. Either read
      // failing leaves what is held, and the owner is read afresh anyway.
      const { landscapeId } = first.owner.workspace
      await exchange.within(Math.min(PLACEMENT_REFRESH_WAIT_MS, left()), Promise.all([
        options.refreshPlacement(), options.directory.reread(landscapeId),
      ])).catch((error: unknown) => {
        if (error instanceof ExchangeClosedError) throw error
        options.onError(error)
      })
    }
    const second = await place(exchange, parsed, options.freshOwner, exclude)
    return left() > 0 ? second : null
  }

  // --------------------------------------------------------------- attempt

  function attempt(exchange: Exchange, destination: Destination, inbound: InboundBody, buffered: Buffer | null): Promise<Attempt> {
    const address = cellAddress(destination.url)
    if (!address) return Promise.resolve('unreached')
    const { request, plan } = exchange
    const release = permits.acquire(address.origin)
    if (!release) { counters.cellFull(address.origin); return Promise.resolve('full') }
    const method = request.method ?? 'GET'
    const secure = address.protocol === 'https:'
    const triedAt = performance.now()
    let upstream: ClientRequest
    try {
      upstream = (secure ? https : http).request({
        protocol: address.protocol,
        hostname: address.hostname.replace(/^\[|\]$/g, ''),
        port: address.port,
        // Never a reused connection: one the cell is closing would make "was it
        // sent?" undecidable. It also closes this one after the response.
        agent: false,
        // `hostname` stays the name: TLS verifies it, whatever the address.
        lookup: options.pool.lookupFor(destination.url),
        method,
        path: plan.target,
        headers: requestHeaders({
          raw: request.rawHeaders, method, body: inbound, bufferedLength: buffered?.length ?? null,
          routed: destination.routed ? 'sync-router' : null,
        }) as unknown as http.OutgoingHttpHeaders,
      })
    } catch (error) {
      release()
      options.onError(error)
      exchange.fail(400, { error: 'request cannot be forwarded', retryable: false })
      return Promise.resolve('answered')
    }
    exchange.use(upstream)

    return new Promise<Attempt>((resolve) => {
      let connected = false
      let headed = false
      const connectTimer = networkTimeout(limits.connectMs, () => upstream.destroy())

      upstream.on('socket', (socket) => {
        socket.once('close', release)
        socket.once(secure ? 'secureConnect' : 'connect', () => {
          connectTimer.clear()
          if (exchange.over) { upstream.destroy(); return }
          connected = true
          exchange.sent = true
          if (plan.entry?.replayable) exchange.watch('read', destination, () => exchange.lost('abandoned'))
          if (buffered) upstream.end(buffered)
          else if (inbound === 'none') upstream.end()
          else request.pipe(upstream)
        })
      })
      // Always followed by `close`, which decides.
      upstream.on('error', ignore)
      upstream.on('close', () => {
        connectTimer.clear()
        release()
        request.unpipe(upstream)
        // With headers here the response speaks for itself, even when what was
        // left of the upload could not be written.
        if (headed) return
        if (!connected && !exchange.over) {
          options.pool.unreached(destination.url, triedAt)
          exchange.unsent()
          resolve('unreached')
          return
        }
        exchange.lost('cut')
        resolve('answered')
      })
      upstream.on('response', (incoming) => {
        headed = true
        release()
        incoming.on('error', ignore)
        if (exchange.over) { upstream.destroy(); resolve('answered'); return }
        if (incoming.statusCode === 503 && incoming.headers[SYNC_HTTP_ROUTE_HEADER] === 'refused') {
          request.unpipe(upstream)
          upstream.destroy()
          exchange.unsent()
          resolve('refused')
          return
        }
        forward(exchange, destination, upstream, incoming)
        resolve('answered')
      })
    })
  }

  function forward(exchange: Exchange, destination: Destination, upstream: ClientRequest, incoming: IncomingMessage): void {
    const { request, response } = exchange
    try {
      response.writeHead(incoming.statusCode!, incoming.statusMessage, responseHeaders(incoming.rawHeaders))
    } catch (error) {
      options.onError(error)
      exchange.lost('cut')
      return
    }
    exchange.relayed('answered')
    let ended = false
    const endStream = destination.routed && request.method === 'GET'
      && String(incoming.headers['content-type'] ?? '').includes('text/event-stream')
      ? () => {
          ended = true
          exchange.unfollow()
          incoming.unpipe(response)
          exchange.finish()
        }
      : null
    exchange.respond(endStream)
    if (endStream) exchange.watch('stream', destination, endStream)
    // Without this Node keeps the headers until the first byte of the body: an
    // event stream that is still silent would look like no answer.
    response.flushHeaders()
    incoming.on('close', () => {
      // Never end a truncated response cleanly: the client would believe it whole.
      if (!incoming.complete && !ended) { exchange.relayed('cut'); response.destroy() }
    })
    incoming.on('end', () => exchange.finish())
    incoming.pipe(response, { end: false })
    // It opened and ended: that is what makes an EventSource come back.
    if (draining) exchange.drain()
  }

  // -------------------------------------------------------------- exchange

  async function run(exchange: Exchange): Promise<void> {
    const { request, plan } = exchange
    const method = request.method ?? 'GET'
    const inbound = inboundBody(request.headers)
    if (inbound === 'unsupported') { exchange.fail(501, { error: 'unsupported transfer coding', retryable: false }); return }

    let buffered: Buffer | null = null
    if (plan.readsBody && inbound !== 'none' && isReadableJson(request.headers)) {
      const reading = readBody(request, limits.bodyBytes)
      try {
        buffered = await exchange.within(limits.bodyMs, reading.body)
      } catch (error) {
        reading.cancel()
        if (error instanceof BodyTooLargeError) exchange.fail(413, { error: 'request body too large', retryable: false })
        else if (error instanceof StepTimeoutError) exchange.fail(408, { error: 'request body too slow', retryable: true })
        else throw error
        return
      }
    }
    const named = requestedCell(plan)
    if (named !== undefined) {
      const cell = options.pool.named(named)
      if (!cell) { exchange.fail(400, { error: 'unknown cell', retryable: false }); return }
      // No other cell is tried: it would answer about itself.
      const only = unplaced(cell.url)
      if (!only || await attempt(exchange, only, inbound, buffered) !== 'answered') {
        exchange.fail(503, { error: 'cell unavailable', retryable: true })
      }
      return
    }
    const parsed = requestedWorkspace(plan, method, buffered ? parseJsonBody(buffered) : undefined)
    const inMemory = inbound === 'none' || buffered !== null

    const first = await place(exchange, parsed, (partition) => options.sampleOwner(partition) ?? options.freshOwner(partition), new Set())
    if (first) {
      const outcome = await attempt(exchange, first, inbound, buffered)
      if (outcome === 'answered') return
      if (outcome !== 'refused' || inMemory) {
        const second = await placeAgain(exchange, parsed, first, outcome)
        if (second) {
          counters.triedAgain()
          if (await attempt(exchange, second, inbound, buffered) === 'answered') return
        }
      }
    }
    exchange.fail(503, { error: UNAVAILABLE, retryable: true })
  }

  const handler = (request: IncomingMessage, response: ServerResponse): void => {
    const plan = planRequest(request.method ?? 'GET', request.url ?? '/')
    if (plan.closed) {
      response.writeHead(404, { 'content-length': '0' })
      response.end()
      return
    }
    const exchange = new Exchange(request, response, plan, {
      watch, log: options.log, lingerMs: limits.lingerMs, counters, onClose: () => exchanges.delete(exchange),
    })
    exchanges.add(exchange)
    if (stopped) { exchange.stop(); return }
    if (draining) exchange.drain()
    exchange.armDeadline(isMcpRequest(plan) ? limits.mcpHeadersMs : limits.headersMs)
    run(exchange).catch((error: unknown) => {
      if (error instanceof ExchangeClosedError) return
      // Placement could not be read: nothing was sent.
      options.onError(error)
      exchange.fail(503, { error: 'workspace routing unavailable', retryable: true })
    })
  }

  return Object.assign(handler, {
    drain(): void {
      draining = true
      for (const exchange of [...exchanges]) exchange.drain()
    },
    async stop(): Promise<void> {
      stopped = true
      for (const exchange of [...exchanges]) exchange.stop()
      await options.draftParents.settled()
    },
    snapshot: (): RouterHttpSnapshot => ({
      exchanges: exchanges.size, waitingHeaders: permits.snapshot(), watched: watch.size,
    }),
    metrics: () => counters.snapshot(),
  })
}
