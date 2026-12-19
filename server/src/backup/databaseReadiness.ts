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

import { Socket } from 'node:net'
import { DatabaseError, Pool } from 'pg'
import { guardIdleClientErrors } from '../db/poolErrorGuard.js'
import { POOL_CONNECT_TIMEOUT_MS } from './backupRestore.js'
import { setLongTimeout } from './longTimer.js'

/**
 * Wait until PostgreSQL ANSWERS, before a drill spends its one attempt per
 * interval on a cluster that is still starting.
 *
 * Compose applies `depends_on: service_healthy` on `up`, not when the Docker
 * daemon restarts its containers: after a host reboot this scheduler and
 * PostgreSQL start together. On the demo stack (logs of 2026-12-12, -13 and
 * -15) the boot sweep and the first tick both failed with "the database system
 * is starting up", and the loop then slept its full 24 h.
 *
 * What this decides, and what it does not:
 *
 *  - Only "does the cluster answer" is retried here. A drill that started and
 *    FAILED keeps the normal cadence: see `createTickCadence`.
 *  - It must not veto a backup the tick could have taken. The probe opens the
 *    same URL as the tick's lock pool, whose connection is the first thing a
 *    tick needs, and is given the same time to connect: a probe that is less
 *    patient than the tick would wait for ever on a slow cluster that the tick
 *    would have backed up.
 *  - Any server error other than "not accepting connections" ends the wait (bad
 *    password, missing database): the tick then runs and reports it. An
 *    unusable URL, password or TLS setting that pg refuses on its own side
 *    looks like an absence from here; the tick would fail on it too, and the
 *    log line carries pg's message.
 *
 * Not `isTransientDbError` (`db.ts`): its list is right for one immediate retry
 * and has neither `ENOTFOUND` nor pg's timeouts, which carry no code.
 *
 * Kept out of `drillScheduler` because importing that module starts a scheduler.
 */

export type ReadinessLogFn = (event: string, fields?: Record<string, unknown>) => void

/** Resolves when the database answered; rejects with what came back instead. */
export type DatabaseProbe = (signal: AbortSignal) => Promise<void>

/**
 * SQLSTATEs with which a server says "not now" rather than answering. Class 08
 * (connection exception) is matched by prefix below.
 */
const NOT_ACCEPTING_SQLSTATES = new Set([
  '57P01', // admin_shutdown
  '57P02', // crash_shutdown
  '57P03', // cannot_connect_now: starting up, shutting down, in recovery
])

/**
 * Did this PROBE failure mean that no usable server was reached?
 *
 * The test is whether the server sent an error, not a list of network errnos:
 * pg's connect and read timeouts carry no code at all, and an errno missing
 * from a list would cost a day without a backup. Valid for a probe, whose only
 * work is to connect and `SELECT 1`. It is NOT valid for an arbitrary error out
 * of a tick, where a plain `Error` can be a configuration refusal.
 */
export function isDatabaseUnreachable(error: unknown): boolean {
  if (!(error instanceof DatabaseError)) return true
  const code = error.code ?? ''
  return code.startsWith('08') || NOT_ACCEPTING_SQLSTATES.has(code)
}

const FIRST_RETRY_MS = 2_000
/** One connection attempt a minute is the most an absent cluster costs. */
const MAX_RETRY_MS = 60_000

/** 2 s, 4 s, 8 s, 16 s, 32 s, then 60 s for as long as it takes. */
export function readinessRetryDelayMs(attempt: number): number {
  return Math.min(MAX_RETRY_MS, FIRST_RETRY_MS * 2 ** (attempt - 1))
}

/** Floor under any sleep between two ticks. */
const MINIMUM_TICK_DELAY_MS = 60_000

/**
 * How long to sleep after each tick.
 *
 * Normally from the START of the run, so a slow drill does not push the
 * schedule later every day; a run that overran its interval starts the next one
 * after the floor rather than accumulating drift.
 *
 * `neverStarted` is a tick that failed BEFORE its drill began: the cluster
 * restarted between the readiness check and the lock, or had no connection slot
 * left. No backup was attempted, so the interval is not spent: 1 min, 2 min,
 * 4 min... for as many of those as follow each other. The cause is deliberately
 * not read: telling a passing refusal from a permanent one is a guess, and the
 * doubling makes the guess unnecessary, since a permanent one is back to the
 * normal cadence after a dozen cheap attempts.
 *
 * A drill that DID start is never reported here as `neverStarted`, even when the
 * cluster went down under it: a dump that brings the cluster down must not be
 * repeated every minute.
 */
export function createTickCadence(intervalMs: number): {
  delayAfterTick(tick: { readonly elapsedMs: number; readonly neverStarted: boolean }): number
} {
  let inARow = 0
  return {
    delayAfterTick({ elapsedMs, neverStarted }) {
      inARow = neverStarted ? inARow + 1 : 0
      if (neverStarted) return Math.min(intervalMs, MINIMUM_TICK_DELAY_MS * 2 ** (inARow - 1))
      return Math.max(MINIMUM_TICK_DELAY_MS, intervalMs - elapsedMs)
    },
  }
}

/**
 * Say how long, and sleep that long or until `signal` aborts.
 *
 * `intervalMs` accepts 720 h, more than one Node timer holds: `setLongTimeout`
 * waits it in slices, and a stop ends whichever slice is in progress.
 */
export async function sleepUntilNextTick(delayMs: number, signal: AbortSignal, log: ReadinessLogFn): Promise<void> {
  log('backup.drill_scheduler_sleeping', { seconds: Math.round(delayMs / 1000) })
  await sleepUnlessAborted(delayMs, signal)
}

/** The tick's own patience to connect, then as much again to be answered. */
const PROBE_CEILING_MS = 2 * POOL_CONNECT_TIMEOUT_MS

/**
 * Ask the database one question on a connection of its own, and leave nothing
 * of it behind.
 *
 * The driver's timeouts are not enough for the second half. pg-pool ends a
 * client whose `onConnect` statement was refused by waiting for the PEER to
 * close, with no timer, so a server that errors there and then goes silent
 * holds the query pending for good. Hence one ceiling over the whole exchange,
 * and a socket this function owns: destroying it settles whatever pg was still
 * waiting for, so no attempt outlives its verdict and a stop does not have to
 * wait for one.
 */
export async function probeDatabase(options: {
  readonly databaseUrl: string
  readonly log: ReadinessLogFn
  readonly signal: AbortSignal
  readonly ceilingMs?: number
}): Promise<void> {
  const { databaseUrl, log, signal, ceilingMs = PROBE_CEILING_MS } = options
  signal.throwIfAborted()
  const socket = new Socket()
  const pool = guardIdleClientErrors(new Pool({
    connectionString: databaseUrl,
    // One statement on one client, so `stream` is called once.
    max: 1,
    stream: () => socket,
    connectionTimeoutMillis: POOL_CONNECT_TIMEOUT_MS,
    application_name: 'maplespire-backup-drill-readiness',
  }), 'drill-readiness', log)
  let cutShort!: (reason: Error) => void
  const cut = new Promise<never>((_, reject) => { cutShort = reject })
  const onAbort = (): void => cutShort(new Error('the scheduler is stopping'))
  signal.addEventListener('abort', onAbort, { once: true })
  const ceiling = setTimeout(
    () => cutShort(new Error(`no answer from the database within ${ceilingMs} ms`)), ceilingMs,
  )
  try {
    // Inside the `try`: pg parses the URL here, and may throw rather than reject.
    const asked = pool.query('SELECT 1')
    // It settles when the socket is destroyed below, possibly after the race.
    asked.catch(() => undefined)
    await Promise.race([asked, cut])
  } finally {
    clearTimeout(ceiling)
    signal.removeEventListener('abort', onAbort)
    void pool.end().catch(() => undefined)
    socket.destroy()
  }
}

/**
 * Resolve `'ready'` once the database answers, or `'stopped'` as soon as
 * `signal` aborts: during a wait, during a probe, or before either.
 *
 * Unbounded in total on purpose. There is nothing to back up while the cluster
 * is absent, and giving up would mean sleeping the interval, which is the defect
 * this replaces. The caller's phase age is what makes a long wait visible.
 */
export async function waitForDatabase(options: {
  readonly probe: DatabaseProbe
  readonly signal: AbortSignal
  readonly log: ReadinessLogFn
}): Promise<'ready' | 'stopped'> {
  const { probe, signal, log } = options
  const startedAt = Date.now()
  for (let attempt = 1; ; attempt += 1) {
    if (signal.aborted) return 'stopped'
    const outcome = await unlessAborted(
      Promise.resolve().then(() => probe(signal)).then(() => null, (error: unknown) => ({ error })),
      signal,
    )
    if (outcome === 'aborted') return 'stopped'
    if (outcome === null || !isDatabaseUnreachable(outcome.error)) {
      // Only after a wait: a line on every healthy tick would say nothing.
      if (attempt > 1) {
        log('backup.drill_database_ready', { attempts: attempt, waitedMs: Date.now() - startedAt })
      }
      return 'ready'
    }
    const delay = readinessRetryDelayMs(attempt)
    const { error } = outcome
    log('backup.drill_waiting_for_database', {
      attempt,
      retryInSeconds: delay / 1000,
      code: (error as { code?: unknown } | null)?.code ?? null,
      error: error instanceof Error ? error.message : String(error),
    })
    await sleepUnlessAborted(delay, signal)
  }
}

/** `work`, or `'aborted'` as soon as the signal fires. `work` must not reject. */
async function unlessAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T | 'aborted'> {
  let onAbort!: () => void
  const aborted = new Promise<'aborted'>((settle) => { onAbort = () => settle('aborted') })
  signal.addEventListener('abort', onAbort, { once: true })
  try {
    return await Promise.race([work, aborted])
  } finally {
    signal.removeEventListener('abort', onAbort)
  }
}

/**
 * The timer is deliberately NOT unref'd: while it runs it is the only
 * handle in the process (the metrics listener is unref'd), so without it Node
 * would drain the loop and exit 0 with no drill ever run.
 */
function sleepUnlessAborted(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((settle) => {
    // A listener added to an already-aborted signal never fires.
    if (signal.aborted) { settle(); return }
    const done = (): void => {
      timer.cancel()
      signal.removeEventListener('abort', done)
      settle()
    }
    const timer = setLongTimeout(done, ms)
    signal.addEventListener('abort', done, { once: true })
  })
}
