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
 * The ceiling on the lease release of a refused boot is EXECUTED here,
 * on simulated timers: a release that never answers (a Redis that never
 * replies) ends the wait AT the ceiling — not before, and not never.
 */
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { releaseWithin, type BoundedReleaseOutcome } from './boundedRelease.js'

const CEILING = 10_000

describe('the lease release of a refused boot is bounded', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  /** Starts the wait and reports its outcome once it settles. */
  function watch(release: (() => Promise<unknown>) | null) {
    let outcome: BoundedReleaseOutcome | undefined
    const done = releaseWithin(release, CEILING).then((value) => { outcome = value })
    return { done, outcome: () => outcome }
  }

  it('a release that NEVER answers: still waiting one millisecond before the ceiling, out AT the ceiling', async () => {
    let calls = 0
    // The stalled Redis: a stop() whose promise never settles.
    const stalled = () => { calls += 1; return new Promise<never>(() => undefined) }
    const wait = watch(stalled)
    await vi.advanceTimersByTimeAsync(CEILING - 1)
    expect(calls, 'the release was attempted').toBe(1)
    expect(wait.outcome(), 'it gave up BEFORE the ceiling').toBeUndefined()
    await vi.advanceTimersByTimeAsync(1)
    await wait.done
    expect(wait.outcome(), 'the wait did not end at the ceiling').toBe('timed-out')
  })

  it('a release that answers in time ends the wait then, and clears the ceiling', async () => {
    const wait = watch(() => new Promise<void>((resolve) => { setTimeout(resolve, 2_000) }))
    await vi.advanceTimersByTimeAsync(2_000)
    await wait.done
    expect(wait.outcome()).toBe('released')
    expect(vi.getTimerCount(), 'the ceiling timer is left behind').toBe(0)
  })

  it('a release that fails, or throws synchronously, is a failure, not an escape', async () => {
    const failures: unknown[] = []
    await expect(releaseWithin(() => Promise.reject(new Error('redis down')), CEILING, (error) => failures.push(error))).resolves.toBe('failed')
    await expect(releaseWithin(() => { throw new Error('sync') }, CEILING, (error) => failures.push(error))).resolves.toBe('failed')
    expect(failures).toHaveLength(2)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('no coordinator: nothing to wait for', async () => {
    await expect(releaseWithin(null, CEILING)).resolves.toBe('none')
  })

  it('index.ts releases the leases through it, with this ceiling, before it exits', async () => {
    const source = await readFile(path.resolve(import.meta.dirname, '../index.ts'), 'utf8')
    const fatal = source.slice(source.indexOf('\nmain().catch('))
    expect(fatal).toMatch(/const LEASE_RELEASE_CEILING_MS = 10_000\n\s*const outcome = await releaseWithin\(\n?\s*syncCellOwnership \? \(\) => syncCellOwnership!\.stop\(\) : null,\n?\s*LEASE_RELEASE_CEILING_MS,/)
    // The log names the same constant, so it cannot state another ceiling.
    expect(fatal).toMatch(/within \$\{LEASE_RELEASE_CEILING_MS\} ms/)
    expect(fatal.indexOf('releaseWithin(')).toBeLessThan(fatal.indexOf('process.exit(1)'))
  })
})
