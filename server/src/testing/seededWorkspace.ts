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
 * `createPerformanceWorkspaceRoot` for a test that seeds a real PostgreSQL.
 *
 * It writes six or seven chunks at once and `PostgresStorageAdapter` lets four
 * through; the others wait two seconds, then are refused
 * (`StoragePoolExhaustedError`). That is the application's policy, right for a
 * server, but on a slow machine it fails the PREPARATION of a test about
 * something else. Here the seed's own writes wait their turn before the adapter,
 * for a place and not for a time. The adapter still refuses one if ANOTHER
 * writer of the same pool holds the places.
 *
 * Only the seed goes through it. What a test does next uses its own adapter,
 * refusals included.
 */
import type { StorageAdapterInterface } from '@automerge/automerge-repo'
import {
  createPerformanceWorkspaceRoot,
  type PerformanceWorkspaceOptions,
  type PerformanceWorkspaceResult,
} from '../performanceSeed/workspace.js'
import type { PerformanceSeedPlan } from '../performanceSeed/generator.js'

/** The adapter's own bound for a pool of five or more (`automergeStorage.ts`). */
const WRITES_AT_ONCE = 4
const WRITES = new Set<PropertyKey>(['save', 'remove', 'removeRange'])

/** The same storage, its writes let in four at a time, first come first served. */
export function queueWrites<T extends StorageAdapterInterface>(storage: T): T {
  let free = WRITES_AT_ONCE
  const waiting: Array<() => void> = []
  const inTurn = async (write: () => Promise<unknown>) => {
    if (free > 0) free -= 1
    else await new Promise<void>((resolve) => { waiting.push(resolve) })
    try {
      return await write()
    } finally {
      // The place goes straight to the next one, never through `free`.
      const next = waiting.shift()
      if (next) next()
      else free += 1
    }
  }
  return new Proxy(storage, {
    get(target, name) {
      const value: unknown = Reflect.get(target, name, target)
      if (typeof value !== 'function') return value
      if (!WRITES.has(name)) return value.bind(target)
      return (...args: unknown[]) => inTurn(() => value.apply(target, args) as Promise<unknown>)
    },
  })
}

export function createSeededWorkspaceRoot(
  storage: StorageAdapterInterface,
  plan: PerformanceSeedPlan,
  options?: PerformanceWorkspaceOptions,
): Promise<PerformanceWorkspaceResult> {
  return createPerformanceWorkspaceRoot(queueWrites(storage), plan, options)
}
