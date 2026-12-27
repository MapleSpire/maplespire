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

import { randomUUID } from 'node:crypto'
import type { Notification, Pool, PoolClient, QueryConfig } from 'pg'
import type { WorkspaceKey } from '../rbac/docScope.js'
import { WORKSPACE_ROUTE_CHANGED_CHANNEL } from '../rbac/workspaceCacheInvalidation.js'
import { placementGroupsOf, type PlacementGroups } from './placementGroup.js'

/**
 * The router's in-memory answer to "which concrete, active version does this
 * upgrade name". It replaces `resolveWorkspaceRoute` on the
 * router's admission path: a key held here costs no PostgreSQL query.
 *
 * It is a ROUTING hint. The target cell authenticates, authorizes and checks
 * its own `owns()`; a stale answer costs a refusal and a reconnect, never a
 * second writer. It reads catalogue tables only (`landscapes`, and the
 * catalogue columns of `versions`), as the per-cell database target requires.
 *
 * ## What bounds staleness
 *
 * The triggers on `versions` and `landscapes` send `workspace_route_changed`
 * at commit. An invalidation EVICTS the landscape at once, then re-reads it.
 * NOTIFY alone proves nothing while nothing arrives: a half-open LISTEN socket
 * is silent too. So the router also sends itself a heartbeat on the same
 * channel. PostgreSQL delivers in commit order, so a
 * heartbeat received proves that every invalidation committed before it was
 * SENT has been received. `confirmedAt` is that send time, and a lookup
 * compares it with its own clock: no timer has to fire for an answer to expire.
 *
 * ## Absent is unknown
 *
 * A key that is not here goes to PostgreSQL (policy (a1)), and so does a key
 * whose confirmation is too old. Those reads share one batched statement at a
 * time with the targeted refreshes, so concurrent misses on one landscape are
 * one read (two when some arrive while it runs: they wait for the next) and a
 * storm of unknown keys is not a storm of statements. A null answer is never
 * remembered.
 */

/** One per router process, whatever the connection rate. */
export const DIRECTORY_HEARTBEAT_MS = 1_000
/** How old the last confirmation may be for a `current` alias to be served.
 * `REPOINT_RESIDUAL_DRAIN_DELAY_MS` is derived from
 * `MAX_ROUTE_BURST_CACHE_TTL_MS`: this must not exceed it, or a tab drained by
 * a repoint comes back onto the old default (`workspaceDirectory.test.ts`
 * asserts the relation). */
export const DIRECTORY_CURRENT_MAX_AGE_MS = 3_000
/** The same for a concrete version, which cannot be repointed: only its
 * deactivation can be missed. It equals the default TTL the router's resolver
 * cache gave concrete versions before the directory. */
export const DIRECTORY_CONCRETE_MAX_AGE_MS = 30_000
/** Belt: what it repairs is a commit that notified nobody (a trigger missing or
 * disabled), which no heartbeat can reveal. */
export const DIRECTORY_FULL_RELOAD_MS = 300_000
/** Three heartbeats PostgreSQL accepted and this listener never received. A
 * count, not a delay: a timer that fires after a stalled event loop would
 * condemn a healthy socket whose bytes are still unread. */
const DEAD_LISTENER_HEARTBEATS = 3
const RECONNECT_MAX_MS = 5_000
const MAX_BATCH = 500
const QUERY_TIMEOUT_MS = 5_000
const FULL_LOAD_TIMEOUT_MS = 15_000

/** `query_timeout` is enforced by the client, which the pool then destroys: it
 * ends the wait AND gives the connection up, so a timed-out read cannot keep a
 * pool slot. `@types/pg` declares it on the client only; pg reads it per query. */
function timed(text: string, timeoutMs: number, values?: unknown[]): QueryConfig {
  const config: QueryConfig & { query_timeout: number } = { text, query_timeout: timeoutMs }
  if (values) config.values = values
  return config
}

interface LandscapeRoute {
  /** The default version, only when it is active: the JOIN of
   * `resolveWorkspaceRoute`. */
  current: string | null
  active: ReadonlySet<string>
  /** ACTIVE draft -> parent version, active or not. A draft that is not here is
   * unknown, not parentless. Neither column changes after the INSERT, so the
   * triggers do not watch them. */
  parents: ReadonlyMap<string, string>
}

interface Waiter {
  resolve: (route: LandscapeRoute | null) => void
  reject: (error: Error) => void
}

export type DirectoryState = 'loading' | 'confirmed' | 'unconfirmed'

export interface WorkspaceDirectorySnapshot {
  state: DirectoryState
  /** Local publication count; two routers' values are not comparable. */
  generation: number
  landscapes: number
  activeVersions: number
  /** Age of the instant up to which every notified commit is known to be reflected. */
  confirmationAgeMs: number | null
  misses: { absent: number; unconfirmed: number }
  reads: { full: number; targeted: number; failed: number }
  listenerLosses: number
}

/** Refused, not unknown: before its first complete read the directory cannot
 * tell a missing workspace from one it has not read. */
export class WorkspaceDirectoryLoadingError extends Error {
  constructor() {
    super('Workspace directory has not loaded')
    this.name = 'WorkspaceDirectoryLoadingError'
  }
}

interface RouteRow {
  id: string
  default_version_id: string | null
  active: string[]
  parents: Record<string, string> | null
  /** Active draft -> its placement group. Read above one partition only. */
  draft_groups?: Record<string, string | null> | null
}

/** A join, not a subquery per landscape: the full read must not depend on an
 * index on `versions.landscape_id`. */
const routesSql = (where: string, grouped: boolean): string => `SELECT l.id, l.default_version_id,
       array_remove(array_agg(v.id), NULL) AS active,
       jsonb_object_agg(v.id, v.parent_version_id)
         FILTER (WHERE v.kind = 'draft' AND v.parent_version_id IS NOT NULL) AS parents${grouped ? `,
       jsonb_object_agg(v.id, v.placement_group_version_id) FILTER (WHERE v.kind = 'draft') AS draft_groups` : ''}
  FROM landscapes l
  LEFT JOIN versions v ON v.landscape_id = l.id AND v.status = 'active'
 ${where}
 GROUP BY l.id`

function decodeRow(row: RouteRow, groups: PlacementGroups | null): LandscapeRoute {
  if (typeof row.id !== 'string' || !row.id || !Array.isArray(row.active)
    || row.active.some((version) => typeof version !== 'string' || !version)
    || (row.default_version_id !== null && typeof row.default_version_id !== 'string')) {
    throw new Error('Malformed workspace directory row')
  }
  // An unusable parent is an unknown one, which has its own lookup. It must not
  // cost every WebSocket its directory.
  const parents = Object.entries(row.parents ?? {}).filter(([, parent]) => typeof parent === 'string' && parent)
  const active = new Set(row.active)
  if (groups) {
    // Kept apart from the routes: an invalidation empties those, and a group
    // never changes. A draft without one stays unknown, alone.
    const drafts = new Map(Object.entries(row.draft_groups ?? {}))
    for (const versionId of active) {
      groups.learn({
        landscapeId: row.id, versionId,
        kind: drafts.has(versionId) ? 'draft' : 'version', group: drafts.get(versionId) ?? null,
      })
    }
  }
  return {
    current: row.default_version_id !== null && active.has(row.default_version_id) ? row.default_version_id : null,
    active,
    parents: new Map(parents),
  }
}

function lookup(route: LandscapeRoute | null | undefined, requested: WorkspaceKey): WorkspaceKey | null {
  if (!route) return null
  if (requested.versionId === 'current') {
    return route.current ? { landscapeId: requested.landscapeId, versionId: route.current } : null
  }
  return route.active.has(requested.versionId) ? requested : null
}

const asError = (error: unknown): Error => error instanceof Error ? error : new Error(String(error))

export class WorkspaceDirectory {
  private routes: Map<string, LandscapeRoute> | null = null
  private activeVersions = 0
  private generation = 0
  private confirmedAt: number | null = null

  private client: PoolClient | null = null
  /** The LISTEN client whose full read has been published. Until then nothing
   * received on a new client may confirm the previous client's entries: the
   * commits made between the two reached neither. */
  private loadedClient: PoolClient | null = null
  private readonly released = new WeakSet<PoolClient>()
  private schema: string | null = null

  private readonly instance = randomUUID()
  private heartbeatSequence = 0
  private receivedSequence = 0
  private unreceived = 0
  private readonly heartbeatsSent = new Map<number, number>()

  private queue = new Map<string, Waiter[]>()
  private batch: { waiters: Map<string, Waiter[]>; stale: Set<string>; wipes: number } | null = null
  private touchedDuringLoad: Set<string> | null = null
  private wipes = 0
  private loadedWipes = 0

  private timer: ReturnType<typeof setInterval> | null = null
  private connecting: Promise<void> | null = null
  private loading: Promise<void> | null = null
  private pumping: Promise<void> | null = null
  private beating: Promise<void> | null = null
  private stopFlight: Promise<void> | null = null
  private stopped = false
  private failedConnects = 0
  private nextConnectAt = 0
  private nextFullReadAt = 0
  private announced: DirectoryState = 'loading'

  private readonly misses = { absent: 0, unconfirmed: 0 }
  private readonly reads = { full: 0, targeted: 0, failed: 0 }
  private listenerLosses = 0

  constructor(private readonly options: {
    db: Pool
    onError: (error: unknown) => void
    log?: (event: string, fields: Record<string, unknown>) => void
    now?: () => number
  }) {
    const maximum = options.db.options?.max
    if (typeof maximum === 'number' && maximum < 2) {
      throw new Error('The workspace directory LISTEN requires a PostgreSQL pool max of at least 2')
    }
  }

  /** Monotonic: a wall clock stepped backwards would extend every age. */
  private now(): number { return (this.options.now ?? (() => performance.now()))() }

  /** Resolves once the first attempt has settled, loaded or not. It never
   * rejects for a database that is down: the router stays up, refuses upgrades
   * and the timer keeps trying. */
  async start(): Promise<void> {
    if (this.stopped || this.timer) return
    this.timer = setInterval(() => this.tick(), DIRECTORY_HEARTBEAT_MS)
    this.timer.unref?.()
    await this.connect()
  }

  /**
   * The concrete active workspace, or null for one that does not exist (404).
   * Synchronous when the directory holds a fresh enough answer; otherwise one
   * shared PostgreSQL read. Throws while nothing has been loaded.
   */
  resolve(requested: WorkspaceKey): WorkspaceKey | Promise<WorkspaceKey | null> {
    if (this.stopped || !this.routes) throw new WorkspaceDirectoryLoadingError()
    const held = lookup(this.routes.get(requested.landscapeId), requested)
    const maximum = requested.versionId === 'current' ? DIRECTORY_CURRENT_MAX_AGE_MS : DIRECTORY_CONCRETE_MAX_AGE_MS
    if (held && this.confirmedAt !== null && this.now() - this.confirmedAt <= maximum) return held
    this.misses[held ? 'unconfirmed' : 'absent'] += 1
    return this.read(requested.landscapeId).then((route) => lookup(route, requested))
  }

  /**
   * The parent of an active draft this directory holds, else null: unknown, and
   * PostgreSQL has the answer. No age check: a parent never changes, and whether
   * the pair still means anything is `resolve`'s answer on the parent.
   */
  draftParent(landscapeId: string, draftId: string): string | null {
    if (this.stopped || !this.routes) throw new WorkspaceDirectoryLoadingError()
    return this.routes.get(landscapeId)?.parents.get(draftId) ?? null
  }

  /** Read one landscape again whatever its age: a cell refused what this
   * directory answered. Shares the batched statement of the misses. */
  async reread(landscapeId: string): Promise<void> {
    await this.read(landscapeId)
  }

  get loaded(): boolean { return this.routes !== null }

  snapshot(): WorkspaceDirectorySnapshot {
    const age = this.confirmedAt === null ? null : this.now() - this.confirmedAt
    return {
      state: !this.routes ? 'loading'
        : age !== null && age <= DIRECTORY_CURRENT_MAX_AGE_MS ? 'confirmed' : 'unconfirmed',
      generation: this.generation,
      landscapes: this.routes?.size ?? 0,
      activeVersions: this.activeVersions,
      confirmationAgeMs: age,
      misses: { ...this.misses },
      reads: { ...this.reads },
      listenerLosses: this.listenerLosses,
    }
  }

  // ------------------------------------------------------------- maintenance

  private tick(): void {
    if (this.stopped) return
    if (!this.client) {
      if (this.now() >= this.nextConnectAt) void this.connect()
    } else if (this.loadedClient === this.client) {
      this.beat(this.client)
      // `loadedWipes` lags when a change of everything found a read running that
      // had already published, or when the read it started failed. Retried here,
      // once a second, and not from the failure itself: that would be a hot loop.
      if ((this.now() >= this.nextFullReadAt || this.loadedWipes !== this.wipes) && !this.loading) {
        // Pushed back before the attempt, so a failing PERIODIC read retries
        // at the next period instead of at every tick.
        this.nextFullReadAt = this.now() + DIRECTORY_FULL_RELOAD_MS
        void this.load(this.client).catch((error) => this.report(error))
      }
    }
    this.announce()
  }

  private announce(): void {
    const { state, landscapes, confirmationAgeMs, generation } = this.snapshot()
    if (state === this.announced) return
    this.announced = state
    this.options.log?.('directory_state', { state, landscapes, confirmationAgeMs, generation })
  }

  private report(error: unknown): void {
    if (this.stopped) return
    try { this.options.onError(error) } catch (observerError) {
      console.error('[workspace-directory] error observer failed:', observerError)
    }
  }

  private connect(): Promise<void> {
    if (this.stopped || this.client) return Promise.resolve()
    if (this.connecting) return this.connecting
    const running = this.performConnect().then(() => {
      this.failedConnects = 0
    }, (error: unknown) => {
      const delay = Math.min(RECONNECT_MAX_MS, 500 * 2 ** Math.min(this.failedConnects, 4))
      this.failedConnects += 1
      this.nextConnectAt = this.now() + delay * (0.75 + Math.random() * 0.5)
      this.report(error)
    }).finally(() => {
      this.connecting = null
      if (!this.stopped) this.announce()
    })
    this.connecting = running
    return running
  }

  private async performConnect(): Promise<void> {
    const client = await this.options.db.connect()
    if (this.stopped) {
      this.destroy(client, new Error('Workspace directory stopped during checkout'))
      return
    }
    this.client = client
    this.schema = null
    this.heartbeatsSent.clear()
    this.receivedSequence = this.heartbeatSequence
    this.unreceived = 0
    client.on('error', (error: Error) => this.lose(client, error))
    client.on('end', () => this.lose(client, new Error('Workspace directory LISTEN connection ended')))
    client.on('notification', (message: Notification) => {
      if (this.client === client) this.receive(client, message)
    })
    try {
      // The schema the triggers will name (TG_TABLE_SCHEMA), resolved on this
      // connection: NOTIFY is database-wide and the tables are not.
      const { rows } = await client.query<{ schema: string | null }>(timed(
        'SELECT n.nspname AS schema FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace'
          + " WHERE c.oid = 'versions'::regclass",
        QUERY_TIMEOUT_MS,
      ))
      if (this.client !== client) throw new Error('Workspace directory LISTEN connection lost while subscribing')
      const schema = rows[0]?.schema
      if (!schema) throw new Error('Workspace directory cannot resolve the schema of versions')
      this.schema = schema
      // LISTEN before the read: a commit between the two is notified.
      await client.query(timed(`LISTEN ${WORKSPACE_ROUTE_CHANGED_CHANNEL}`, QUERY_TIMEOUT_MS))
      // A read begun for the previous client refuses to publish; let it end
      // rather than join it.
      if (this.loading) await this.loading.catch(() => undefined)
      await this.load(client)
    } catch (error) {
      this.destroy(client, asError(error))
      throw error
    }
  }

  /** Release exactly once, and destroy: a subscribed or half-open connection
   * must not go back to the pool. */
  private destroy(client: PoolClient, error: Error): void {
    if (this.client === client) this.client = null
    if (this.released.has(client)) return
    this.released.add(client)
    client.release(error)
  }

  private lose(client: PoolClient, error: Error): void {
    if (this.released.has(client)) return
    this.destroy(client, error)
    if (this.stopped) return
    this.listenerLosses += 1
    this.options.log?.('directory_listener_lost', { detail: error.message })
    // Entries stay: they expire by age. The reconnect replaces all of them.
    this.nextConnectAt = this.now()
    void this.connect()
  }

  private receive(client: PoolClient, message: Notification): void {
    if (message.channel !== WORKSPACE_ROUTE_CHANGED_CHANNEL) return
    let payload: { schema?: unknown; landscapeId?: unknown; heartbeat?: unknown; sequence?: unknown }
    try {
      payload = JSON.parse(message.payload ?? '') as typeof payload
      if (!payload || typeof payload !== 'object') throw new Error('not an object')
    } catch {
      // Nothing here falls back on a TTL, so an unreadable invalidation is an
      // invalidation of everything.
      this.invalidateAll(client)
      return
    }
    if (payload.schema !== this.schema) return
    if (payload.heartbeat !== undefined) {
      if (payload.heartbeat === this.instance && typeof payload.sequence === 'number') {
        this.confirm(client, payload.sequence)
      }
      return
    }
    if (typeof payload.landscapeId === 'string') this.invalidate(payload.landscapeId)
    else this.invalidateAll(client)
  }

  private beat(client: PoolClient): void {
    if (this.beating || !this.schema) return
    const sequence = ++this.heartbeatSequence
    this.heartbeatsSent.set(sequence, this.now())
    // Through the pool, not the LISTEN client: what is tested is whether a
    // commit made ELSEWHERE reaches this listener.
    this.beating = this.options.db.query(timed(
      `SELECT pg_notify('${WORKSPACE_ROUTE_CHANGED_CHANNEL}', $1)`,
      QUERY_TIMEOUT_MS,
      [JSON.stringify({ schema: this.schema, heartbeat: this.instance, sequence })],
    )).then(() => {
      if (this.client !== client || sequence <= this.receivedSequence) return
      this.unreceived += 1
      if (this.unreceived >= DEAD_LISTENER_HEARTBEATS) {
        this.lose(client, new Error(`Workspace directory LISTEN connection missed ${this.unreceived} heartbeats`))
      }
    }, (error: unknown) => {
      // PostgreSQL did not take it: that says nothing about the listener.
      this.heartbeatsSent.delete(sequence)
      this.report(error)
    }).finally(() => { this.beating = null })
  }

  private confirm(client: PoolClient, sequence: number): void {
    const sentAt = this.heartbeatsSent.get(sequence)
    if (sentAt === undefined) return
    this.receivedSequence = sequence
    this.unreceived = 0
    for (const known of this.heartbeatsSent.keys()) {
      if (known <= sequence) this.heartbeatsSent.delete(known)
    }
    if (this.loadedClient !== client) return
    this.confirmedAt = Math.max(this.confirmedAt ?? sentAt, sentAt)
    this.announce()
  }

  // ------------------------------------------------------------ invalidation

  private setRoute(landscapeId: string, route: LandscapeRoute | null): void {
    if (!this.routes) return
    this.activeVersions -= this.routes.get(landscapeId)?.active.size ?? 0
    if (route) {
      this.routes.set(landscapeId, route)
      this.activeVersions += route.active.size
    } else this.routes.delete(landscapeId)
  }

  private invalidate(landscapeId: string): void {
    this.setRoute(landscapeId, null)
    this.touchedDuringLoad?.add(landscapeId)
    this.batch?.stale.add(landscapeId)
    if (this.routes) this.enqueue(landscapeId)
  }

  private invalidateAll(client: PoolClient): void {
    this.wipes += 1
    if (this.routes) {
      this.routes = new Map()
      this.activeVersions = 0
    }
    // A read already running sees `wipes` move and reads again.
    if (!this.loading) void this.load(client).catch((error) => this.report(error))
  }

  // ------------------------------------------------------------------- reads

  private load(client: PoolClient): Promise<void> {
    if (this.loading) return this.loading
    const running = this.performLoad(client).finally(() => {
      this.loading = null
      this.touchedDuringLoad = null
    })
    this.loading = running
    return running
  }

  private async performLoad(client: PoolClient): Promise<void> {
    for (;;) {
      const wipes = this.wipes
      const touched = new Set<string>()
      this.touchedDuringLoad = touched
      const startedAt = this.now()
      this.reads.full += 1
      const groups = placementGroupsOf(this.options.db)
      let rows: RouteRow[]
      try {
        ({ rows } = await this.options.db.query<RouteRow>(timed(routesSql('', groups !== null), FULL_LOAD_TIMEOUT_MS)))
      } catch (error) {
        this.reads.failed += 1
        throw error
      }
      if (this.client !== client) throw new Error('Workspace directory LISTEN connection lost during a full read')
      if (wipes !== this.wipes) continue
      // Decoded whole before anything is replaced: a malformed read keeps the
      // previous directory.
      const next = new Map(rows.map((row) => [row.id, decodeRow(row, groups)]))
      for (const landscapeId of touched) {
        // This row may predate the invalidation. What a later targeted read
        // published does not.
        const newer = this.routes?.get(landscapeId)
        if (newer) next.set(landscapeId, newer)
        else next.delete(landscapeId)
      }
      this.routes = next
      this.activeVersions = 0
      for (const route of next.values()) this.activeVersions += route.active.size
      this.generation += 1
      // A targeted read still running was issued before this publication, maybe
      // before a listener was lost: what it missed was notified to nobody. It
      // may answer those who asked, not replace a row of this read.
      if (this.batch) for (const landscapeId of this.batch.waiters.keys()) this.batch.stale.add(landscapeId)
      this.loadedClient = client
      this.loadedWipes = wipes
      this.confirmedAt = Math.max(this.confirmedAt ?? startedAt, startedAt)
      this.nextFullReadAt = this.now() + DIRECTORY_FULL_RELOAD_MS * (0.9 + Math.random() * 0.2)
      for (const landscapeId of touched) if (!next.has(landscapeId)) this.enqueue(landscapeId)
      return
    }
  }

  private read(landscapeId: string): Promise<LandscapeRoute | null> {
    // Never joined to a statement already sent: it may predate a commit whose
    // notification is still on its way, and answer 404 for a version that
    // exists. Waiting for the next one costs one more statement's time.
    return new Promise((resolve, reject) => this.enqueue(landscapeId, { resolve, reject }))
  }

  private enqueue(landscapeId: string, waiter?: Waiter): void {
    if (this.stopped) {
      waiter?.reject(new WorkspaceDirectoryLoadingError())
      return
    }
    const waiting = this.queue.get(landscapeId)
    if (waiting) { if (waiter) waiting.push(waiter) } else this.queue.set(landscapeId, waiter ? [waiter] : [])
    this.startPump()
  }

  private startPump(): void {
    if (this.pumping || this.stopped || this.queue.size === 0) return
    this.pumping = Promise.resolve().then(() => this.pump()).finally(() => {
      this.pumping = null
      // An upgrade can queue between pump's last look at the queue and this
      // callback; nothing else would ever read for it.
      this.startPump()
    })
  }

  private async pump(): Promise<void> {
    while (this.queue.size > 0 && !this.stopped) {
      const waiters = new Map<string, Waiter[]>()
      for (const [landscapeId, waiting] of this.queue) {
        if (waiters.size >= MAX_BATCH) break
        waiters.set(landscapeId, waiting)
        this.queue.delete(landscapeId)
      }
      const batch = { waiters, stale: new Set<string>(), wipes: this.wipes }
      this.batch = batch
      this.reads.targeted += 1
      const groups = placementGroupsOf(this.options.db)
      try {
        const { rows } = await this.options.db.query<RouteRow>(timed(
          routesSql('WHERE l.id = ANY($1::text[])', groups !== null),
          QUERY_TIMEOUT_MS,
          [[...waiters.keys()]],
        ))
        const read = new Map(rows.map((row) => [row.id, decodeRow(row, groups)]))
        for (const [landscapeId, waiting] of waiters) {
          const route = read.get(landscapeId) ?? null
          // An invalidation during the read forbids PUBLISHING it, and queued a
          // newer read. Every upgrade waiting here asked before it was issued,
          // and may still use it.
          if (!batch.stale.has(landscapeId) && batch.wipes === this.wipes) {
            this.setRoute(landscapeId, route)
            this.generation += 1
          }
          for (const waiter of waiting) waiter.resolve(route)
        }
      } catch (error) {
        // The entries stay evicted, so nothing stale is served: the next
        // upgrade that needs one asks again.
        this.reads.failed += 1
        this.report(error)
        for (const waiting of waiters.values()) for (const waiter of waiting) waiter.reject(asError(error))
      } finally {
        this.batch = null
      }
    }
  }

  stop(): Promise<void> {
    if (this.stopFlight) return this.stopFlight
    this.stopped = true
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    if (this.client) this.destroy(this.client, new Error('Workspace directory stopped'))
    for (const waiting of this.queue.values()) {
      for (const waiter of waiting) waiter.reject(new WorkspaceDirectoryLoadingError())
    }
    this.queue.clear()
    // Joined, not cancelled: the caller ends the pool next. Each is bounded by
    // its checkout plus its own query timeout, PROVIDED the pool bounds what it
    // runs on a new connection (`ROUTER_QUERY_TIMEOUT_MS` in routerMain.ts).
    this.stopFlight = Promise.allSettled([this.connecting, this.loading, this.pumping, this.beating]).then(() => undefined)
    return this.stopFlight
  }
}
