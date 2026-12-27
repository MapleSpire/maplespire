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
 * A lease release a process waits for BEFORE it exits, bounded.
 *
 * `index.ts` calls it when the cell refuses to start on an unclassified route:
 * `SyncCellOwnershipCoordinator.stop()` waits on Redis, and a Redis that never
 * answers would keep the refused process alive and never ready instead of
 * letting it restart. The ceiling bounds the WAIT, not the work: when it fires
 * the release may still be in flight, the process exits anyway, and the leases
 * expire at their TTL — the outcome without any release, no worse.
 * `boundedRelease.test.ts` proves, on simulated timers, that the wait ends AT
 * the ceiling and not before.
 */
export type BoundedReleaseOutcome = 'released' | 'failed' | 'none' | 'timed-out'

export async function releaseWithin(
  release: (() => Promise<unknown>) | null,
  ceilingMs: number,
  onFailure: (error: unknown) => void = () => undefined,
): Promise<BoundedReleaseOutcome> {
  if (!release) return 'none'
  // `Promise.resolve().then(release)`: a SYNCHRONOUS throw from `release` is a
  // failure like any other, not an escape past the ceiling.
  const released = Promise.resolve().then(release).then(
    () => 'released' as const,
    (error: unknown) => {
      onFailure(error)
      return 'failed' as const
    },
  )
  let ceiling: NodeJS.Timeout | undefined
  const timedOut = new Promise<'timed-out'>((resolve) => { ceiling = setTimeout(() => resolve('timed-out'), ceilingMs) })
  try {
    return await Promise.race([released, timedOut])
  } finally {
    clearTimeout(ceiling)
  }
}
