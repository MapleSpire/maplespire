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

import { spawn, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, type AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import pg from 'pg'
import { afterEach, describe, expect, it } from 'vitest'
import { SIGNAL_ARGS, SIGNAL_STDIO, signalChild } from '../testing/childSignal.js'
import { BAD_PASSWORD, NO_SLOT_LEFT, STARTING_UP, startRefusingCluster, type Refusal } from '../testing/refusingCluster.js'

/**
 * The REAL scheduler entrypoint, in its own process, against a cluster that is
 * still starting.
 *
 * Importing `drillScheduler.ts` starts a scheduler, so its loop can only be
 * driven from outside. Only the last case needs a database: what the others test
 * is what the loop does with a refusal, and `refusingCluster` sends those.
 */

const SERVER_DIR = fileURLToPath(new URL('../..', import.meta.url))
const TOKEN = 'readiness-test'
const LOCK_APPLICATION = 'maplespire-backup-drill'

type Line = { event: string; [field: string]: unknown }

async function freePort(): Promise<number> {
  const server = createServer()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address() as AddressInfo
  await new Promise<void>((settle) => server.close(() => settle()))
  return port
}

const cleanups: (() => Promise<unknown>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function startAgainst(
  decide: (application: string, nth: number) => Refusal, extraEnv: Record<string, string> = {},
) {
  const cluster = await startRefusingCluster(decide)
  cleanups.push(() => cluster.close())
  return { cluster, ...await startScheduler(cluster.url, extraEnv) }
}

async function startScheduler(databaseUrl: string, extraEnv: Record<string, string> = {}) {
  const bundles = await mkdtemp(join(tmpdir(), 'drill-readiness-'))
  cleanups.push(() => rm(bundles, { recursive: true, force: true }))
  const metricsPort = await freePort()
  const env: NodeJS.ProcessEnv = { ...process.env }
  for (const key of Object.keys(env)) if (key.startsWith('BACKUP_')) delete env[key]
  const child: ChildProcess = spawn(process.execPath, [...SIGNAL_ARGS, '--import', 'tsx', 'src/backup/drillScheduler.ts'], {
    cwd: SERVER_DIR,
    env: {
      ...env,
      DATABASE_URL: databaseUrl,
      BACKUP_BUNDLE_ROOT: bundles,
      BACKUP_DRILL_COLD_API: 'off',
      BACKUP_DRILL_METRICS_PORT: String(metricsPort),
      METRICS_TOKEN: TOKEN,
      ...extraEnv,
    },
    stdio: SIGNAL_STDIO,
    windowsHide: true,
  })
  const exited = once(child, 'exit') as Promise<[number | null, string | null]>
  cleanups.push(async () => { if (child.exitCode === null) { child.kill('SIGKILL'); await exited } })

  let out = ''
  child.stdout!.on('data', (chunk) => { out += String(chunk) })
  child.stderr!.on('data', (chunk) => { out += String(chunk) })
  // The last piece may be half a line: only terminated ones are parsed.
  const lines = (): Line[] => out.split('\n').slice(0, -1)
    .filter((line) => line.startsWith('{')).map((line) => JSON.parse(line) as Line)
  const events = (name: string): Line[] => lines().filter((line) => line.event === name)
  const until = async (what: string, ready: () => boolean): Promise<void> => {
    const deadline = Date.now() + 45_000
    while (!ready()) {
      if (Date.now() > deadline || child.exitCode !== null) throw new Error(`never saw ${what}:\n${out}`)
      await new Promise((settle) => setTimeout(settle, 25))
    }
  }
  const phase = async (): Promise<{ phase: string; ageSeconds: number }> => {
    const response = await fetch(`http://127.0.0.1:${metricsPort}/metrics`, { headers: { authorization: `Bearer ${TOKEN}` } })
    const match = /scheduler_phase_age_seconds\{phase="(\w+)"\} (\S+)/.exec(await response.text())
    if (!match) throw new Error('no phase age in the exposition')
    return { phase: match[1], ageSeconds: Number(match[2]) }
  }
  return { child, exited, events, until, phase, output: () => out }
}

describe('drillScheduler against a cluster that is still starting (real process)', () => {
  it('REGRESSION: asks again instead of sleeping the interval, then runs its tick once the database answers', async () => {
    // The demo sequence of 2026-12-12, -13 and -15: sweep failed, tick failed,
    // `drill_scheduler_sleeping` 86400, all on "starting up".
    let starting = true
    const s = await startAgainst(() => (starting ? STARTING_UP : BAD_PASSWORD))
    await s.until('two refused attempts', () => s.cluster.connections.length >= 2)
    // Long enough for a scheduler that gives up to say so.
    await s.until('a wait or a sleep', () =>
      s.events('backup.drill_waiting_for_database').length >= 2 || s.events('backup.drill_scheduler_sleeping').length > 0)
    expect(s.events('backup.drill_scheduler_sleeping'), s.output()).toEqual([])
    expect(s.events('backup.drill_boot_sweep_failed')).toEqual([])
    expect(s.events('backup.drill_scheduler_error')).toEqual([])
    const waiting = await s.phase()
    expect(waiting.phase).toBe('waiting_for_database')
    // The second refusal came 2 s into the wait: an age restarted by every
    // attempt would read near zero here, and no alert could ever fire.
    expect(waiting.ageSeconds).toBeGreaterThan(1.9)

    starting = false
    await s.until('the sleep after the tick', () => s.events('backup.drill_scheduler_sleeping').length > 0)
    // It stopped waiting because the server ANSWERED. The refusal is then the
    // sweep's and the tick's to report.
    expect(s.events('backup.drill_database_ready')).toHaveLength(1)
    expect(s.events('backup.drill_boot_sweep_failed')).toHaveLength(1)
    expect(s.events('backup.drill_scheduler_error')).toHaveLength(1)
    expect(String(s.events('backup.drill_scheduler_error')[0].error)).toContain('password authentication failed')
    expect((await s.phase()).phase).toBe('sleeping')

    signalChild(s.child, 'SIGTERM')
    expect((await s.exited)[0]).toBe(0)
  }, 90_000)

  it('SIGTERM ends the wait at once: no sweep, no tick, exit 0', async () => {
    const s = await startAgainst(() => STARTING_UP)
    // The third delay is 8 s, so leaving in under 5 is the interruption and not
    // the timer running out.
    await s.until('the third refusal', () => s.events('backup.drill_waiting_for_database').length >= 3)
    const signalledAt = Date.now()
    signalChild(s.child, 'SIGTERM')
    const [code] = await s.exited
    expect(Date.now() - signalledAt).toBeLessThan(5_000)
    expect(code).toBe(0)
    expect(s.events('backup.drill_scheduler_stopped')).toHaveLength(1)
    expect(s.events('backup.drill_boot_sweep_failed')).toEqual([])
    expect(s.events('backup.drill_scheduler_error')).toEqual([])
    expect(new Set(s.cluster.connections)).toEqual(new Set(['maplespire-backup-drill-readiness']))
  }, 90_000)

  it('SIGTERM ends a probe that nobody answers: exit 0 without waiting out its ceiling', async () => {
    const s = await startAgainst(() => 'hang')
    await s.until('the first probe', () => s.cluster.connections.length === 1)
    const signalledAt = Date.now()
    signalChild(s.child, 'SIGTERM')
    const [code] = await s.exited
    expect(Date.now() - signalledAt).toBeLessThan(5_000)
    expect(code).toBe(0)
    expect(s.events('backup.drill_scheduler_stopped')).toHaveLength(1)
  }, 90_000)

  it('waits before the TICK too, under its own phase, and a stop ends that wait', async () => {
    // Up for the boot check, gone by the time the tick comes due.
    const s = await startAgainst((_, nth) => (nth === 1 ? BAD_PASSWORD : STARTING_UP))
    await s.until('a wait or a sleep', () =>
      s.events('backup.drill_waiting_for_database').length >= 3 || s.events('backup.drill_scheduler_sleeping').length > 0)
    // The control: boot got past its own check, so this wait is the tick's.
    expect(s.events('backup.drill_boot_sweep_failed')).toHaveLength(1)
    expect(s.events('backup.drill_scheduler_sleeping')).toEqual([])
    expect(s.cluster.connections).not.toContain(LOCK_APPLICATION)
    const waiting = await s.phase()
    expect(waiting.phase).toBe('waiting_for_database')
    expect(waiting.ageSeconds).toBeGreaterThan(5.9)
    // The third delay is 8 s.
    const signalledAt = Date.now()
    signalChild(s.child, 'SIGTERM')
    expect((await s.exited)[0]).toBe(0)
    expect(Date.now() - signalledAt).toBeLessThan(5_000)
    expect(s.cluster.connections).not.toContain(LOCK_APPLICATION)
  }, 90_000)

  it('a tick wears `running`, then `stopping` once asked to stop, and does not sleep after it', async () => {
    const s = await startAgainst((application) => (application === LOCK_APPLICATION ? 'hang' : BAD_PASSWORD))
    await s.until('the lock connection', () => s.cluster.connections.includes(LOCK_APPLICATION))
    expect((await s.phase()).phase).toBe('running')
    signalChild(s.child, 'SIGTERM')
    await s.until('the stop', () => s.events('backup.drill_scheduler_stopping').length > 0)
    expect((await s.phase()).phase).toBe('stopping')
    await s.cluster.close()
    expect((await s.exited)[0]).toBe(0)
    expect(s.events('backup.drill_scheduler_sleeping')).toEqual([])
  }, 90_000)

  it('the lock is as patient as the probe: an answer after 6 s is an answer', async () => {
    // Less patient, every tick would fail on a slow cluster the probe accepts.
    const s = await startAgainst((application) =>
      (application === LOCK_APPLICATION ? { ...BAD_PASSWORD, delayMs: 6_000 } : BAD_PASSWORD))
    await s.until('the end of the tick', () => s.events('backup.drill_scheduler_error').length > 0)
    expect(String(s.events('backup.drill_scheduler_error')[0].error)).toContain('password authentication failed')
  }, 90_000)

  it('a tick refused at the lock is retried after 1 min, then 2, then 4, whatever the refusal', async () => {
    // Only the lock's connection is refused, and by a server that is up: every
    // probe finds it there. The two first sleeps are shortened in the child, by
    // their exact length, so the log still says what was asked for.
    const shorten = 'const real = globalThis.setTimeout;'
      + 'globalThis.setTimeout = (fn, ms, ...rest) => real(fn, ms === 60000 || ms === 120000 ? 1000 : ms, ...rest)'
    const s = await startAgainst(
      (application) => (application === LOCK_APPLICATION ? NO_SLOT_LEFT : BAD_PASSWORD),
      { NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(shorten)}` },
    )
    await s.until('three sleeps', () => s.events('backup.drill_scheduler_sleeping').length >= 3)
    expect(s.events('backup.drill_scheduler_sleeping').map((line) => line.seconds)).toEqual([60, 120, 240])
    expect(s.cluster.connections.filter((application) => application === LOCK_APPLICATION)).toHaveLength(3)
    expect(s.events('backup.drill_scheduler_error')).toHaveLength(3)
    signalChild(s.child, 'SIGTERM')
    expect((await s.exited)[0]).toBe(0)
  }, 90_000)
})

/** The key of `drillScheduler.ts`, which cannot be imported. */
const LOCK_KEY = 7_243_119_002

const FAILING_DRILL = {
  // Makes the drill itself throw, once the lock is held and before it needs
  // `pg_dump`: `pgToolsFromEnv` refuses a host without a port.
  BACKUP_POSTGRES_CONTAINER: 'unused',
  BACKUP_POSTGRES_DOCKER_HOST: 'unused',
  // The boot sweep reads the whole cluster, which other suites share: at
  // this cadence it only claims restore databases older than 20 days.
  BACKUP_DRILL_INTERVAL_HOURS: '500',
  BACKUP_DRILL_DEADLINE_HOURS: '490',
}

/** Its own database: advisory locks are per database, and the key is a constant. */
async function ownDatabase() {
  const database = `drill_cadence_${process.pid}_${Date.now()}`
  const admin = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL })
  await admin.connect()
  cleanups.push(() => admin.end())
  await admin.query(`CREATE DATABASE "${database}" TEMPLATE template0`)
  cleanups.push(() => admin.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`))
  const url = new URL(process.env.TEST_DATABASE_URL!)
  url.pathname = `/${database}`
  return {
    url: url.toString(),
    /** Off, the server still ANSWERS: the probe passes and the lock is refused. */
    accept: (yes: boolean) => admin.query(`ALTER DATABASE "${database}" ALLOW_CONNECTIONS ${yes}`),
  }
}

describe.skipIf(!process.env.TEST_DATABASE_URL)('drillScheduler against a real cluster (real process)', () => {
  it('a drill that STARTED and failed keeps the full cadence', async () => {
    const s = await startScheduler((await ownDatabase()).url, FAILING_DRILL)
    await s.until('the sleep after the tick', () => s.events('backup.drill_scheduler_sleeping').length > 0)
    // The control: the lock was taken, so the failure below is the drill's.
    expect(s.events('db.advisory_lock_acquired')).toHaveLength(1)
    expect(String(s.events('backup.drill_scheduler_error')[0].error)).toContain('BACKUP_POSTGRES_DOCKER_PORT')
    expect(s.events('backup.drill_waiting_for_database')).toEqual([])
    expect(s.events('backup.drill_scheduler_sleeping')[0].seconds).toBeGreaterThan(499 * 3_600)
    signalChild(s.child, 'SIGTERM')
    expect((await s.exited)[0]).toBe(0)
  }, 90_000)

  it('REGRESSION: a 720 h cadence sleeps, on Node\'s own timers, and SIGTERM still ends it at once', async () => {
    const s = await startScheduler((await ownDatabase()).url, {
      ...FAILING_DRILL, BACKUP_DRILL_INTERVAL_HOURS: '720', BACKUP_DRILL_DEADLINE_HOURS: '700',
    })
    await s.until('the sleep after the tick', () => s.events('backup.drill_scheduler_sleeping').length > 0)
    expect(s.events('backup.drill_scheduler_sleeping')[0].seconds).toBeGreaterThan(719 * 3_600)
    // An overflowing timer wakes after 1 ms and the next tick follows.
    await new Promise((settle) => setTimeout(settle, 1_500))
    expect(s.events('db.advisory_lock_acquired'), s.output()).toHaveLength(1)
    expect(s.events('backup.drill_scheduler_sleeping')).toHaveLength(1)
    expect((await s.phase()).phase).toBe('sleeping')
    expect(s.output()).not.toContain('TimeoutOverflowWarning')
    const signalledAt = Date.now()
    signalChild(s.child, 'SIGTERM')
    expect((await s.exited)[0]).toBe(0)
    expect(Date.now() - signalledAt).toBeLessThan(5_000)
  }, 90_000)

  it('never repeats a backup early: each tick is judged on its own, whatever came before it', async () => {
    const database = await ownDatabase()
    await database.accept(false)
    // SIGUSR2 ends the sleep in progress, so the test decides when each tick
    // comes due and what it will find.
    const wake = 'const real = globalThis.setTimeout; let last;'
      + 'globalThis.setTimeout = (fn, ms, ...rest) => {'
      + ' const timer = real(fn, ms, ...rest); if (ms >= 60000) last = { timer, fn }; return timer };'
      + "process.on('SIGUSR2', () => { if (!last.timer._destroyed) { clearTimeout(last.timer); last.fn() } })"
    const s = await startScheduler(database.url, {
      ...FAILING_DRILL, NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(wake)}`,
    })
    const slept = () => s.events('backup.drill_scheduler_sleeping').map((line) => Number(line.seconds))
    const drills = () => s.events('db.advisory_lock_acquired').length
    const sleepAfterTick = async (nth: number): Promise<number> => {
      if (nth > 1) signalChild(s.child, 'SIGUSR2')
      await s.until(`the sleep after tick ${nth}`, () => slept().length >= nth)
      return slept()[nth - 1]
    }
    const FULL = 499 * 3_600

    // Refused at the lock: no backup was attempted, and the wait grows.
    expect(await sleepAfterTick(1)).toBe(60)
    expect(await sleepAfterTick(2)).toBe(120)
    expect(drills()).toBe(0)

    // A drill that starts and fails ends the fast retries, every time.
    await database.accept(true)
    expect(await sleepAfterTick(3)).toBeGreaterThan(FULL)
    expect(drills()).toBe(1)
    expect(await sleepAfterTick(4)).toBeGreaterThan(FULL)
    expect(drills()).toBe(2)

    // Refused again: retried soon, from the first delay and not from the third.
    const holder = new pg.Client({ connectionString: database.url })
    await holder.connect()
    cleanups.push(() => holder.end())
    await holder.query('SELECT pg_advisory_lock($1)', [LOCK_KEY])
    await database.accept(false)
    expect(await sleepAfterTick(5)).toBe(60)

    // A tick that does not throw, right after one that did. Here the key is held
    // elsewhere; a SUCCESSFUL drill leaves the loop by the same path, and must
    // not be followed by another backup minutes later.
    await database.accept(true)
    expect(await sleepAfterTick(6)).toBeGreaterThan(FULL)
    expect(s.events('backup.drill_skipped_lock_held')).toHaveLength(1)
    expect(s.events('backup.drill_scheduler_error')).toHaveLength(5)

    // And it reset the count, like a drill that ran.
    await database.accept(false)
    expect(await sleepAfterTick(7)).toBe(60)
    expect(drills()).toBe(2)

    signalChild(s.child, 'SIGTERM')
    expect((await s.exited)[0]).toBe(0)
  }, 120_000)
})
