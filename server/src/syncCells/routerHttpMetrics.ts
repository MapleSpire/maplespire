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

import { createHash } from 'node:crypto'
import type { MetricSample } from '../runtime/metrics.js'

/** Every label below comes from one of these tuples, or from the list of cells
 * (`SYNC_ROUTER_CELLS`) plus `unlisted`. Never from a request. */
export const REQUEST_KINDS = ['workspace-query', 'workspace-path', 'workspace-body', 'mixed', 'global', 'per-process', 'internal', 'unknown'] as const
/** How a request ended, once each:
 *  - `answered`: a cell's answer, whatever its status, was relayed;
 *  - `cut`: its answer stopped in the middle, with the cell or with the router;
 *  - `unavailable`: 503, and no cell ran it;
 *  - `lost`: sent, and its answer never came;
 *  - `refused`: the router itself refused it (too large, too slow, malformed);
 *  - `client_gone`: its client left before any answer. */
export const REQUEST_OUTCOMES = ['answered', 'cut', 'unavailable', 'lost', 'refused', 'client_gone'] as const
export const LOST_CAUSES = ['cut', 'deadline', 'abandoned'] as const
export const CELL_EXIT_REASONS = ['unreachable', 'probes', 'identity'] as const
const UNLISTED = 'unlisted'

export type RequestKind = (typeof REQUEST_KINDS)[number]
export type RequestOutcome = (typeof REQUEST_OUTCOMES)[number]
export type LostCause = (typeof LOST_CAUSES)[number]
export type CellExitReason = (typeof CELL_EXIT_REASONS)[number]

export class RouterHttpCounters {
  private readonly requests = new Map<string, number>()
  private readonly lost: Record<LostCause, number> = { cut: 0, deadline: 0, abandoned: 0 }
  private readonly full = new Map<string, number>()
  private secondTries = 0

  ended(kind: RequestKind, outcome: RequestOutcome): void { add(this.requests, `${kind} ${outcome}`) }
  answerLost(cause: LostCause): void { this.lost[cause] += 1 }
  /** By address: the list of cells gives it a name when it is read. */
  cellFull(origin: string): void { add(this.full, origin) }
  triedAgain(): void { this.secondTries += 1 }

  snapshot(): RouterHttpMetrics {
    return {
      requests: (kind, outcome) => this.requests.get(`${kind} ${outcome}`) ?? 0,
      lost: { ...this.lost }, full: Object.fromEntries(this.full), secondTries: this.secondTries,
    }
  }
}

function add(counts: Map<string, number>, key: string): void { counts.set(key, (counts.get(key) ?? 0) + 1) }

export interface RouterHttpMetrics {
  requests: (kind: RequestKind, outcome: RequestOutcome) => number
  lost: Record<LostCause, number>
  full: Record<string, number>
  secondTries: number
}

export interface CellPoolMetrics {
  cells: Array<{ id: string; url: string; ready: boolean; exits: Record<CellExitReason, number>; returns: number }>
  unlistedOwners: number
}

/** Seconds. 0.1 is the alerting threshold. */
export const LOOP_DELAY_BUCKETS = ['0.01', '0.025', '0.05', '0.1', '0.25', '0.5', '1', '2.5', '5', '+Inf'] as const
const LOOP_SAMPLE_MS = 20

/** How late a timer of this process fires: the time its loop could not give to
 * anybody. A histogram, so that Prometheus adds and compares routers. */
export class LoopDelay {
  private readonly buckets = LOOP_DELAY_BUCKETS.map(() => 0)
  private sum = 0
  private count = 0
  private timer: ReturnType<typeof setTimeout> | undefined

  start(): void {
    const due = performance.now() + LOOP_SAMPLE_MS
    this.timer = setTimeout(() => {
      this.observe(Math.max(0, performance.now() - due) / 1_000)
      this.start()
    }, LOOP_SAMPLE_MS)
    this.timer.unref?.()
  }

  observe(seconds: number): void {
    this.sum += seconds
    this.count += 1
    LOOP_DELAY_BUCKETS.forEach((le, index) => { if (le === '+Inf' || seconds <= Number(le)) this.buckets[index]! += 1 })
  }

  stop(): void { clearTimeout(this.timer) }
  snapshot(): { buckets: number[]; sum: number; count: number } { return { buckets: [...this.buckets], sum: this.sum, count: this.count } }
}

/** What two routers of one installation must have in common, as a number that
 * Prometheus can compare: 48 bits, exact in a double. */
export function topologyFingerprint(topology: {
  topologyGeneration: string
  partitionCount: number
  placementMode: string
  reservedPartitions: readonly number[]
  cells: ReadonlyArray<{ id: string; url: string }>
}): number {
  const { topologyGeneration, partitionCount, placementMode, reservedPartitions, cells } = topology
  const text = JSON.stringify([topologyGeneration, partitionCount, placementMode, reservedPartitions,
    cells.map(({ id, url }) => `${id}=${url}`)])
  return Number.parseInt(createHash('sha256').update(text).digest('hex').slice(0, 12), 16)
}

export function syncRouterHttpMetricSamples(input: {
  loop: ReturnType<LoopDelay['snapshot']>
  fingerprint: number
  http?: RouterHttpMetrics
  /** Waiting for headers, by address. */
  waiting?: Record<string, number>
  waitingLimit: number
  pool?: CellPoolMetrics
}): MetricSample[] {
  const { loop, http, pool } = input
  const cells = pool?.cells ?? []
  const listed = new Set(cells.map(({ url }) => url))
  /** One value per listed cell, and one for all the others together. */
  const byCell = (counts: Record<string, number> = {}) => [
    ...cells.map(({ id, url }) => ({ cell: id, value: counts[url] ?? 0 })),
    { cell: UNLISTED, value: Object.entries(counts).reduce((sum, [url, value]) => (listed.has(url) ? sum : sum + value), 0) },
  ]
  return [
    {
      name: 'maplespire_sync_router_event_loop_delay_seconds',
      help: 'How late a 20 ms timer of the router fires: the time during which it served nobody.',
      type: 'histogram',
      values: [
        ...LOOP_DELAY_BUCKETS.map((le, index) => ({ suffix: '_bucket' as const, labels: { le }, value: loop.buckets[index]! })),
        { suffix: '_sum', value: Number(loop.sum.toFixed(6)) },
        { suffix: '_count', value: loop.count },
      ],
    },
    {
      name: 'maplespire_sync_router_topology_fingerprint',
      help: 'Partitions, generation, placement mode and list of cells of this router, as one number: two routers must show the same.',
      type: 'gauge',
      values: [{ value: input.fingerprint }],
    },
    {
      name: 'maplespire_sync_router_http_requests_total',
      help: 'HTTP requests that ended, by class of route and by outcome (routerHttpMetrics.ts REQUEST_OUTCOMES).',
      type: 'counter',
      values: REQUEST_KINDS.flatMap((kind) => REQUEST_OUTCOMES.map((outcome) => (
        { labels: { kind, outcome }, value: http?.requests(kind, outcome) ?? 0 }))),
    },
    {
      name: 'maplespire_sync_router_http_answers_lost_total',
      help: 'Requests sent to a cell whose answer never came: connection cut, deadline, or a read given up because its cell was gone.',
      type: 'counter',
      values: LOST_CAUSES.map((cause) => ({ labels: { cause }, value: http?.lost[cause] ?? 0 })),
    },
    {
      name: 'maplespire_sync_router_http_second_tries_total',
      help: 'Requests sent to a second cell because the first one ran nothing.',
      type: 'counter',
      values: [{ value: http?.secondTries ?? 0 }],
    },
    {
      name: 'maplespire_sync_router_cell_waiting_requests',
      help: 'Requests waiting for the response headers of a cell.',
      type: 'gauge',
      values: byCell(input.waiting).map(({ cell, value }) => ({ labels: { cell }, value })),
    },
    {
      name: 'maplespire_sync_router_cell_waiting_limit',
      help: 'How many requests may wait for one cell.',
      type: 'gauge',
      values: [{ value: input.waitingLimit }],
    },
    {
      name: 'maplespire_sync_router_cell_full_total',
      help: 'Requests turned away from a cell because too many were waiting for it.',
      type: 'counter',
      values: byCell(http?.full).map(({ cell, value }) => ({ labels: { cell }, value })),
    },
    {
      name: 'maplespire_sync_router_cell_ready',
      help: 'Whether the router sends requests that no workspace places to this cell. No series without a list of cells.',
      type: 'gauge',
      values: cells.map(({ id: cell, ready }) => ({ labels: { cell }, value: ready ? 1 : 0 })),
    },
    {
      name: 'maplespire_sync_router_cell_exits_total',
      help: 'Times a cell left the pool: a connection failed, its probes failed, or another cell answers under its name.',
      type: 'counter',
      values: cells.flatMap(({ id: cell, exits }) => CELL_EXIT_REASONS.map((reason) => ({ labels: { cell, reason }, value: exits[reason] }))),
    },
    {
      name: 'maplespire_sync_router_cell_returns_total',
      help: 'Times a cell came back to the pool.',
      type: 'counter',
      values: cells.map(({ id: cell, returns }) => ({ labels: { cell }, value: returns })),
    },
    {
      name: 'maplespire_sync_router_unlisted_owners',
      help: 'Addresses of partition owners that are not in the list of cells, since the start of the router. Zero without a list.',
      type: 'gauge',
      values: [{ value: pool?.unlistedOwners ?? 0 }],
    },
  ]
}
