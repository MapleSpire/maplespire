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

import type { Pool } from 'pg'
import { resolveMergeParentWorkspace, type MergeParentPlacement } from './workspaceRoute.js'

/** At its limit: nothing was read, the request may come back. */
export class DraftParentLookupBusyError extends Error {
  constructor() {
    super('Too many draft parent lookups are running')
    this.name = 'DraftParentLookupBusyError'
  }
}

/**
 * Lookups at once for a pool of `poolMax`. They share it with the two LISTEN
 * connections, the directory's reads and its heartbeat. A pool of 3 leaves one
 * connection for all of those: the pool serves its waiters in order and a
 * lookup past the limit is refused, so a heartbeat waits for at most this many
 * lookups, whatever the number of callers.
 */
export const draftParentLookupLimit = (poolMax: number): number => Math.max(1, Math.min(4, poolMax - 3))

/**
 * The parent of a draft the directory does not hold (merged, or created a
 * moment ago), before anyone is authenticated (design §3.2, §11 I7): one read
 * in flight per draft, a limit across drafts, no answer remembered.
 *
 * A place is given back when the SQL REALLY ends. A caller that stops waiting
 * cancels neither the pool's wait nor the statement; giving its place back then
 * would let a flood queue on the pool without limit.
 */
export class DraftParentLookup {
  private readonly flights = new Map<string, Promise<MergeParentPlacement>>()

  constructor(private readonly options: {
    db: Pool
    limit: number
    read?: typeof resolveMergeParentWorkspace
  }) {}

  resolve(landscapeId: string, draftId: string): Promise<MergeParentPlacement> {
    const key = JSON.stringify([landscapeId, draftId])
    const existing = this.flights.get(key)
    if (existing) return existing
    if (this.flights.size >= this.options.limit) return Promise.reject(new DraftParentLookupBusyError())
    const read = this.options.read ?? resolveMergeParentWorkspace
    const flight = Promise.resolve().then(() => read(this.options.db, landscapeId, draftId))
      .finally(() => { this.flights.delete(key) })
    this.flights.set(key, flight)
    // Every caller may have left before a failure: it is theirs, not unhandled.
    flight.catch(() => undefined)
    return flight
  }

  get running(): number { return this.flights.size }

  /** Joined, not cancelled: the caller ends the pool next. */
  async settled(): Promise<void> { await Promise.allSettled(this.flights.values()) }
}
