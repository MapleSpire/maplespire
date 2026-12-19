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

import pg from 'pg'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BAD_PASSWORD, STARTING_UP, startRefusingCluster, type Refusal } from '../testing/refusingCluster.js'
import {
  createTickCadence, isDatabaseUnreachable, probeDatabase, readinessRetryDelayMs, sleepUntilNextTick, waitForDatabase,
} from './databaseReadiness.js'

/** Literals throughout: a bound derived from the constant under test agrees
 *  with any value that constant is given. */

function serverError(code: string | undefined, message = 'refused'): Error {
  const error = new pg.DatabaseError(message, message.length, 'error')
  error.code = code
  return error
}

describe('isDatabaseUnreachable — did a server answer the probe?', () => {
  it.each(['57P01', '57P02', '57P03', '08006', '08P01'])('SQLSTATE %s: not accepting work', (code) => {
    expect(isDatabaseUnreachable(serverError(code))).toBe(true)
  })

  it.each(['28P01', '3D000', '53300', '42501', '57014', 'XX000'])('SQLSTATE %s: it answered', (code) => {
    expect(isDatabaseUnreachable(serverError(code))).toBe(false)
  })

  it('a server error without a code is still an answer', () => {
    expect(isDatabaseUnreachable(serverError(undefined))).toBe(false)
  })

  it('anything the server did not send is an absence, with or without an errno', () => {
    // pg's own timeouts carry no code, and a Compose service that is not up yet
    // does not even resolve.
    for (const code of ['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'EPIPE']) {
      expect(isDatabaseUnreachable(Object.assign(new Error(code), { code }))).toBe(true)
    }
    expect(isDatabaseUnreachable(new Error('timeout exceeded when trying to connect'))).toBe(true)
  })
})

describe('the delays', () => {
  it('retries soon, backs off, and never waits more than a minute', () => {
    expect([1, 2, 3, 4, 5, 6, 7].map(readinessRetryDelayMs))
      .toEqual([2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000])
    // Days of outage: `2 ** attempt` overflows to Infinity, the delay must not.
    expect(readinessRetryDelayMs(5_000)).toBe(60_000)
  })

  it('keeps the cadence from the START of a run', () => {
    expect(createTickCadence(86_400_000).delayAfterTick({ elapsedMs: 400_000, neverStarted: false })).toBe(86_000_000)
  })

  it('never goes under a minute after an overrun', () => {
    expect(createTickCadence(900_000).delayAfterTick({ elapsedMs: 2_000_000, neverStarted: false })).toBe(60_000)
  })

  it('does not spend the interval on ticks whose drill never began, and backs off to it', () => {
    const cadence = createTickCadence(86_400_000)
    const delays = Array.from({ length: 14 }, () => cadence.delayAfterTick({ elapsedMs: 5, neverStarted: true }))
    expect(delays.slice(0, 4)).toEqual([60_000, 120_000, 240_000, 480_000])
    // A permanent refusal is back to the normal cadence, and never past it.
    expect(delays.slice(10)).toEqual([61_440_000, 86_400_000, 86_400_000, 86_400_000])
  })

  it('a tick that ran restores the cadence, and the next lost one starts again at a minute', () => {
    // A count that stuck would dump every few minutes from then on.
    const cadence = createTickCadence(86_400_000)
    const after = (neverStarted: boolean) => cadence.delayAfterTick({ elapsedMs: 0, neverStarted })
    expect([true, true, true, false, false, true].map(after))
      .toEqual([60_000, 120_000, 240_000, 86_400_000, 86_400_000, 60_000])
  })
})

describe('sleepUntilNextTick', () => {
  afterEach(() => { vi.useRealTimers() })

  it('sleeps exactly what it logs', async () => {
    vi.useFakeTimers()
    const log = vi.fn()
    const done = vi.fn()
    void sleepUntilNextTick(86_397_000, new AbortController().signal, log).then(done)
    expect(log.mock.calls).toEqual([['backup.drill_scheduler_sleeping', { seconds: 86_397 }]])
    await vi.advanceTimersByTimeAsync(86_396_999)
    expect(done).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(done).toHaveBeenCalledTimes(1)
  })

  it.each([[597, 2_149_200_000], [720, 2_592_000_000]])(
    'REGRESSION: %i h is slept in full, though one Node timer cannot hold it', async (_, ms) => {
      // Past 2^31-1 ms a Node timer fires after 1 ms: the drills ran back to back.
      vi.useFakeTimers()
      const done = vi.fn()
      void sleepUntilNextTick(ms, new AbortController().signal, vi.fn()).then(done)
      await vi.advanceTimersByTimeAsync(ms - 1)
      expect(done).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      expect(done).toHaveBeenCalledTimes(1)
    },
  )

  it('a stop ends a 720 h sleep at once, in its first slice and in its last', async () => {
    vi.useFakeTimers()
    for (const after of [1_000, 2_200_000_000]) {
      const stopper = new AbortController()
      const done = vi.fn()
      void sleepUntilNextTick(2_592_000_000, stopper.signal, vi.fn()).then(done)
      await vi.advanceTimersByTimeAsync(after)
      expect(done).not.toHaveBeenCalled()
      stopper.abort()
      await vi.advanceTimersByTimeAsync(0)
      expect(done).toHaveBeenCalledTimes(1)
      expect(vi.getTimerCount()).toBe(0)
    }
  })

  it('ends at once on a stop, whether it comes during the sleep or before it', async () => {
    vi.useFakeTimers()
    for (const early of [true, false]) {
      const stopper = new AbortController()
      if (early) stopper.abort()
      const done = vi.fn()
      void sleepUntilNextTick(86_400_000, stopper.signal, vi.fn()).then(done)
      stopper.abort()
      await vi.advanceTimersByTimeAsync(0)
      expect(done).toHaveBeenCalledTimes(1)
      expect(vi.getTimerCount()).toBe(0)
    }
  })
})

describe('waitForDatabase', () => {
  afterEach(() => { vi.useRealTimers() })

  function harness(probe: () => Promise<void>) {
    vi.useFakeTimers()
    const stopper = new AbortController()
    const log = vi.fn()
    const asked = vi.fn(probe)
    let result: string | undefined
    void waitForDatabase({ probe: asked, signal: stopper.signal, log }).then((value) => { result = value })
    return { stopper, log, asked, result: () => result, settle: () => vi.advanceTimersByTimeAsync(0) }
  }

  it('asks once and says nothing when the database answers', async () => {
    const h = harness(async () => undefined)
    await h.settle()
    expect(h.result()).toBe('ready')
    expect(h.asked).toHaveBeenCalledTimes(1)
    expect(h.log).not.toHaveBeenCalled()
  })

  it('asks again after each bounded delay until the database answers', async () => {
    let calls = 0
    const h = harness(async () => { calls += 1; if (calls < 4) throw serverError('57P03', 'starting up') })
    await h.settle()
    expect(h.asked).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1_999)
    expect(h.asked).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(h.asked).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(4_000)
    expect(h.asked).toHaveBeenCalledTimes(3)
    expect(h.result()).toBeUndefined()
    await vi.advanceTimersByTimeAsync(8_000)
    expect(h.result()).toBe('ready')
    expect(h.log.mock.calls.map(([event]) => event)).toEqual([
      'backup.drill_waiting_for_database', 'backup.drill_waiting_for_database',
      'backup.drill_waiting_for_database', 'backup.drill_database_ready',
    ])
    expect(h.log.mock.calls[0][1]).toEqual({ attempt: 1, retryInSeconds: 2, code: '57P03', error: 'starting up' })
    expect(h.log.mock.calls[3][1]).toEqual({ attempts: 4, waitedMs: 14_000 })
  })

  it('never gives up while the database is absent', async () => {
    const h = harness(async () => { throw new Error('absent') })
    await vi.advanceTimersByTimeAsync(3 * 86_400_000)
    expect(h.result()).toBeUndefined()
    expect(h.asked.mock.calls.length).toBeGreaterThan(4_000)
  })

  it('lets the tick report a refusal: an answer ends the wait', async () => {
    const h = harness(async () => { throw serverError('28P01') })
    await h.settle()
    expect(h.result()).toBe('ready')
    expect(h.asked).toHaveBeenCalledTimes(1)
  })

  it('a stop interrupts the delay at once and leaves no timer', async () => {
    const h = harness(async () => { throw serverError('57P03') })
    await h.settle()
    expect(vi.getTimerCount()).toBe(1)
    h.stopper.abort()
    await h.settle()
    expect(h.result()).toBe('stopped')
    expect(vi.getTimerCount()).toBe(0)
    expect(h.asked).toHaveBeenCalledTimes(1)
  })

  it('a stop interrupts a probe that never answers', async () => {
    const h = harness(() => new Promise(() => undefined))
    await h.settle()
    expect(h.asked).toHaveBeenCalledTimes(1)
    h.stopper.abort()
    await h.settle()
    expect(h.result()).toBe('stopped')
  })

  it('does not ask at all once stopped', async () => {
    vi.useFakeTimers()
    const stopper = new AbortController()
    stopper.abort()
    const probe = vi.fn(async () => undefined)
    await expect(waitForDatabase({ probe, signal: stopper.signal, log: vi.fn() })).resolves.toBe('stopped')
    expect(probe).not.toHaveBeenCalled()
  })

  it('hands the stop to the probe, so an attempt in flight can end its socket', async () => {
    const h = harness(async () => undefined)
    await h.settle()
    expect(h.asked).toHaveBeenCalledWith(h.stopper.signal)
  })

  it('treats a probe that throws synchronously as any other failure', async () => {
    let calls = 0
    const h = harness((() => { calls += 1; if (calls === 1) throw new Error('sync'); return Promise.resolve() }))
    await vi.advanceTimersByTimeAsync(2_000)
    expect(h.result()).toBe('ready')
  })
})

describe('probeDatabase — the real driver against a server that refuses', () => {
  const clusters: Awaited<ReturnType<typeof startRefusingCluster>>[] = []
  afterEach(async () => { for (const cluster of clusters.splice(0)) await cluster.close() })

  async function against(refusal: Refusal) {
    const cluster = await startRefusingCluster(() => refusal)
    clusters.push(cluster)
    return cluster
  }
  const live = () => new AbortController().signal
  /** What the probe rejected with, or `null` when it resolved. */
  const verdict = (databaseUrl: string, options: { signal?: AbortSignal; ceilingMs?: number } = {}) =>
    probeDatabase({ databaseUrl, log: vi.fn(), signal: live(), ...options })
      .then(() => null, (error: unknown) => error)

  it('reads a cluster that is starting up as absent, and one that refuses the password as an answer', async () => {
    for (const [refusal, unreachable] of [[STARTING_UP, true], [BAD_PASSWORD, false]] as const) {
      const cluster = await against(refusal)
      expect(isDatabaseUnreachable(await verdict(cluster.url))).toBe(unreachable)
      // Distinguishable in `pg_stat_activity` from the lock's session.
      expect(cluster.connections).toEqual(['maplespire-backup-drill-readiness'])
    }
  })

  it('reads a closed port as absent', async () => {
    const cluster = await against(STARTING_UP)
    await cluster.close()
    clusters.length = 0
    expect(isDatabaseUnreachable(await verdict(cluster.url))).toBe(true)
  })

  it('rejects on an unusable URL and leaves no timer armed', async () => {
    vi.useFakeTimers()
    try {
      expect(await verdict('postgres://u:p@127.0.0.1:99999999/d')).toBeInstanceOf(Error)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('is as patient as the tick: an answer after 6 s is an answer', async () => {
    // A probe bounded at 5 s waited for ever on a cluster the tick, which gives
    // a connection 30 s, would have backed up. Default bounds on purpose.
    const cluster = await against({ ...BAD_PASSWORD, delayMs: 6_000 })
    expect(isDatabaseUnreachable(await verdict(cluster.url))).toBe(false)
  }, 15_000)

  it.each([
    ['accepts the socket and never speaks', 'hang'],
    // pg-pool then waits for the PEER to close, and arms no timer.
    ['refuses the first statement and goes silent', { code: '57P01', message: 'terminated', onStatement: true, keepOpen: true }],
  ] as const)('ends at its ceiling, socket included, on a server that %s', async (_, refusal) => {
    const cluster = await against(refusal)
    const error = await verdict(cluster.url, { ceilingMs: 300 })
    expect(String(error)).toContain('no answer from the database within 300 ms')
    expect(isDatabaseUnreachable(error)).toBe(true)
    await vi.waitFor(() => expect(cluster.openSockets()).toBe(0), 2_000)
  })

  it('ends within a minute when no ceiling is given', async () => {
    const cluster = await against({ ...STARTING_UP, onStatement: true, keepOpen: true })
    const realTimeout = globalThis.setTimeout
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const settled = vi.fn()
      void probeDatabase({ databaseUrl: cluster.url, log: () => undefined, signal: new AbortController().signal })
        .catch(settled)
      // Real I/O under a frozen clock: the session has to be open before the
      // clock moves, or pg's 30 s to connect would expire instead.
      await new Promise((settle) => realTimeout(settle, 500))
      expect(cluster.connections).toHaveLength(1)
      await vi.advanceTimersByTimeAsync(59_000)
      expect(settled).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(2_000)
      expect(settled).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('leaves no socket behind a server that refuses and never closes', async () => {
    const cluster = await against({ ...STARTING_UP, keepOpen: true })
    expect(isDatabaseUnreachable(await verdict(cluster.url))).toBe(true)
    await vi.waitFor(() => expect(cluster.openSockets()).toBe(0), 2_000)
  })

  it('ends, socket included, when the scheduler stops', async () => {
    const cluster = await against('hang')
    const stopper = new AbortController()
    const asked = verdict(cluster.url, { signal: stopper.signal })
    await vi.waitFor(() => expect(cluster.connections).toHaveLength(1), 2_000)
    stopper.abort()
    expect(String(await asked)).toContain('stopping')
    await vi.waitFor(() => expect(cluster.openSockets()).toBe(0), 2_000)
  })

  it.skipIf(!process.env.TEST_DATABASE_URL)('resolves against a real cluster', async () => {
    expect(await verdict(process.env.TEST_DATABASE_URL!)).toBeNull()
  })
})
