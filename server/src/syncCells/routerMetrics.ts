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

import type { MetricSample } from '../runtime/metrics.js'
import type { DirectoryState, WorkspaceDirectorySnapshot } from './workspaceDirectory.js'

export type RouterAdmissionOutcome = 'connected' | 'rejected' | 'failed'
export type RouterMetricsSnapshot = {
  admissions: Record<RouterAdmissionOutcome, number>
  /** Upgrades sent to a second owner after the first one refused. */
  reroutes: number
  ownerRefreshAgeSeconds: number
}

/** Local counters only. The clock is monotone and the epoch is the END of a
 * successful raw owner read, including a confirmed absence. A cache hit, an
 * in-flight or failed read, and a placement refresh are not owner refreshes. */
export function createRouterMetrics(now: () => number = () => performance.now()) {
  const admissions: Record<RouterAdmissionOutcome, number> = { connected: 0, rejected: 0, failed: 0 }
  let lastOwnerReadAt: number | null = null
  let reroutes = 0
  return {
    admission(outcome: RouterAdmissionOutcome): void { admissions[outcome] += 1 },
    ownerReadSucceeded(): void { lastOwnerReadAt = now() },
    rerouted(): void { reroutes += 1 },
    snapshot(): RouterMetricsSnapshot {
      return {
        admissions: { ...admissions },
        reroutes,
        ownerRefreshAgeSeconds: lastOwnerReadAt === null ? Number.NaN : Math.max(0, now() - lastOwnerReadAt) / 1_000,
      }
    },
  }
}

/** Synchronous exposition: no lookup, refresh or readiness probe. */
export function syncRouterMetricSamples(
  topology: 'pending' | 'confirmed' | 'mismatch',
  snapshot?: RouterMetricsSnapshot,
  directory?: WorkspaceDirectorySnapshot,
  /** Age of the resident owner map's last sample. */
  ownerMapAgeMs?: number | null,
): MetricSample[] {
  const ownerAges = [snapshot?.ownerRefreshAgeSeconds, typeof ownerMapAgeMs === 'number' ? ownerMapAgeMs / 1_000 : undefined]
    .filter((age): age is number => age !== undefined && Number.isFinite(age))
  const stateValue: Record<DirectoryState, number> = { loading: 0, confirmed: 1, unconfirmed: 2 }
  return [
    {
      name: 'maplespire_sync_router_topology_state',
      help: 'Router boot topology: 0 pending, 1 confirmed once, 2 fatal mismatch (may disappear before a scrape).',
      type: 'gauge',
      values: [{ value: topology === 'mismatch' ? 2 : topology === 'confirmed' ? 1 : 0 }],
    },
    {
      name: 'maplespire_sync_router_admissions_total',
      help: 'Completed WebSocket upgrade attempts: connected proxy, local rejection, or lookup/proxy failure; not active tunnels.',
      type: 'counter',
      values: [
        { labels: { outcome: 'connected' }, value: snapshot?.admissions.connected ?? 0 },
        { labels: { outcome: 'rejected' }, value: snapshot?.admissions.rejected ?? 0 },
        { labels: { outcome: 'failed' }, value: snapshot?.admissions.failed ?? 0 },
      ],
    },
    {
      name: 'maplespire_sync_router_owner_refresh_age_seconds',
      help: 'Monotonic seconds since the last successful owner read, single or resident-map sample (including absence); NaN before any success.',
      type: 'gauge',
      values: [{ value: ownerAges.length ? Math.min(...ownerAges) : Number.NaN }],
    },
    {
      name: 'maplespire_sync_router_reroutes_total',
      help: 'Upgrades a cell refused and the router sent to another owner found by a fresh read.',
      type: 'counter',
      values: [{ value: snapshot?.reroutes ?? 0 }],
    },
    {
      name: 'maplespire_sync_router_directory_state',
      help: 'In-memory workspace directory: 0 never loaded (every upgrade is refused), 1 confirmed by a recent heartbeat, 2 unconfirmed (aliases fall back to PostgreSQL).',
      type: 'gauge',
      values: [{ value: stateValue[directory?.state ?? 'loading'] }],
    },
    {
      name: 'maplespire_sync_router_directory_confirmation_age_seconds',
      help: 'Age of the instant up to which every notified route change is known to be reflected; NaN before the first load.',
      type: 'gauge',
      values: [{ value: typeof directory?.confirmationAgeMs === 'number' ? directory.confirmationAgeMs / 1_000 : Number.NaN }],
    },
    {
      name: 'maplespire_sync_router_directory_entries',
      help: 'Entries held by the in-memory workspace directory.',
      type: 'gauge',
      values: [
        { labels: { kind: 'landscape' }, value: directory?.landscapes ?? 0 },
        { labels: { kind: 'active-version' }, value: directory?.activeVersions ?? 0 },
      ],
    },
    {
      name: 'maplespire_sync_router_directory_misses_total',
      help: 'Upgrades that needed PostgreSQL: key absent from the directory, or present but not confirmed recently enough.',
      type: 'counter',
      values: [
        { labels: { reason: 'absent' }, value: directory?.misses.absent ?? 0 },
        { labels: { reason: 'unconfirmed' }, value: directory?.misses.unconfirmed ?? 0 },
      ],
    },
    {
      name: 'maplespire_sync_router_directory_reads_total',
      help: 'PostgreSQL route reads issued by the directory, and how many of them failed (a failed read is also counted under its kind).',
      type: 'counter',
      values: [
        { labels: { kind: 'full' }, value: directory?.reads.full ?? 0 },
        { labels: { kind: 'targeted' }, value: directory?.reads.targeted ?? 0 },
        { labels: { kind: 'failed' }, value: directory?.reads.failed ?? 0 },
      ],
    },
    {
      name: 'maplespire_sync_router_directory_listener_losses_total',
      help: 'Notification subscriptions the directory lost or declared dead.',
      type: 'counter',
      values: [{ value: directory?.listenerLosses ?? 0 }],
    },
  ]
}
