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

import { afterEach, describe, expect, it, vi } from 'vitest'
import { Repo } from '@automerge/automerge-repo'
import { StaticDeltaProjector } from './staticDeltaProjector.js'

/**
 * the reload-tail fix — the static reload chain (`reloadTail`).
 *
 * (1) A workspace tail that never settles (a zombie publication) must not
 *     park the reload chain, and with it the recovery of every OTHER
 *     document of the instance: `hydrateControlDocuments` and
 *     `recoverChangedDocuments` waited for EVERY workspace tail, unbounded.
 * (2) A `stop()` whose drain passed its ceiling returns without waiting for
 *     the reload tick in flight, and no `stop()` waits for a `start()` it
 *     landed in; a `start()` in the same process must not run its own reload
 *     beside either.
 *
 * A pool fake, not Postgres: the property is about which awaits the chain
 * makes, and every statement the chain issues is answered (or parked) here.
 * The recovery's pass itself is stubbed (`adoptOrRunUnderRecoveryLease`), so
 * what is counted is the recovery REACHING a document, nothing it writes.
 */

/** The separator `keyOf` uses, BUILT rather than typed: a literal NUL in a
 * source file is invisible. */
const NUL = String.fromCharCode(0)
const STUCK = `land-a${NUL}version`

type Row = Record<string, unknown>
type Answer = { rows: Row[]; rowCount: number }

const isDescriptorSelect = (sql: string) => sql.includes('FROM read_model_static_workspaces workspace')
const isBackfill = (sql: string) => sql.includes('SET entity_id = diagram.id')
const isQueueSelect = (sql: string) => sql.includes('queue.revision > queue.projected_revision')
const isZeroSweep = (sql: string) => sql.includes('JOIN read_model_document_watermarks wm')

const poolLike = (query: (sql: string, params?: unknown[]) => Promise<Answer>) => ({
  query,
  connect: async () => ({ query, release: () => undefined }),
})

const running: StaticDeltaProjector[] = []
afterEach(async () => {
  for (const projector of running.splice(0)) await projector.stop().catch(() => undefined)
  vi.restoreAllMocks()
})

type Internal = {
  workspaceTails: Map<string, Promise<void>>
  overdueTails: Map<string, Promise<void>>
  tailWaitWakers: Set<() => void>
  reloadRunsInFlight: number
  reloadTimer: unknown
  watchTimer: unknown
  stopped: boolean
  stopDrainCeilingMs: number
  reloadTailWaitCeilingMs: number
  reloadDescriptors: () => Promise<void>
  adoptOrRunUnderRecoveryLease: (...args: unknown[]) => Promise<void> | undefined
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

const until = async (condition: () => boolean, timeoutMs = 5_000) => {
  const deadline = Date.now() + timeoutMs
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('condition not reached')
    await pause(5)
  }
}

/**
 * Two static workspaces, `land-a` (the one whose tail the cases make stuck)
 * and `land-b`, each with one diagram document owed in the durable queue,
 * served by a pool fake; the projector built, NOT started; the reload every
 * `reloadMs`. `parkBackfill()` makes the NEXT descriptor reload's first
 * statement wait until `releaseBackfill()`; `parkQueue()` the same for the
 * NEXT recovery SELECT. `withRoot` adds a root control document to `land-b`;
 * `emptyQueue` answers the recovery SELECT with no row.
 */
function harness(options: { reloadMs: number; tailCeilingMs: number; withRoot?: boolean; emptyQueue?: boolean }) {
  const repo = new Repo({})
  const owedA = repo.create<{ title: string }>({ title: 'a' }).documentId
  const owedB = repo.create<{ title: string }>({ title: 'b' }).documentId
  const root = options.withRoot ? repo.create<{ title: string }>({ title: 'root' }).documentId : null
  const park = { backfill: false, queue: false }
  let parked: (() => void) | null = null
  const statements: Array<{ sql: string; params: unknown[] }> = []
  const query = async (sql: string, params: unknown[] = []): Promise<Answer> => {
    statements.push({ sql, params })
    const which = isBackfill(sql) ? 'backfill' : isQueueSelect(sql) ? 'queue' : null
    if (which && park[which]) {
      park[which] = false
      await new Promise<void>((resolve) => { parked = resolve })
    }
    if (isDescriptorSelect(sql)) {
      const row = (landscape: string, documentId: string, kind = 'diagram') => ({
        landscape_id: landscape, version_id: 'version', document_id: documentId,
        kind, entity_id: kind === 'diagram' ? `diagram-${documentId}` : null, org_id: 'org',
      })
      const rows = [row('land-a', owedA), row('land-b', owedB)]
      if (root) rows.push(row('land-b', root, 'root'))
      return { rows, rowCount: rows.length }
    }
    if (isQueueSelect(sql)) {
      if (options.emptyQueue) return { rows: [], rowCount: 0 }
      // The fake does not filter: the SQL exclusion is read off the
      // parameters, the per-row exclusion off what is reached.
      const rows = [{ document_id: owedA, revision: '1' }, { document_id: owedB, revision: '1' }]
      return { rows, rowCount: rows.length }
    }
    return { rows: [], rowCount: 0 }
  }
  const projector = new StaticDeltaProjector(repo, poolLike(query) as never, 60_000, options.reloadMs)
  running.push(projector)
  const internal = projector as unknown as Internal
  internal.reloadTailWaitCeilingMs = options.tailCeilingMs
  // The zombie tails below never settle: every stop() would wait the 10 s
  // production drain ceiling for each.
  internal.stopDrainCeilingMs = 50
  // The recovery's pass, stubbed: what is counted is the recovery reaching
  // a document.
  const reached = vi.spyOn(internal, 'adoptOrRunUnderRecoveryLease').mockReturnValue(undefined)
  const reachedIds = () => reached.mock.calls.map((call) => (call[1] as { documentId: string }).documentId)
  return {
    repo, projector, internal, owedA, owedB, root, reached, reachedIds, statements,
    parkBackfill: () => { park.backfill = true },
    parkQueue: () => { park.queue = true },
    isParked: () => parked !== null,
    release: () => { parked?.(); parked = null },
    overdueLogs: (warn: ReturnType<typeof vi.spyOn>) => warn.mock.calls
      .map(([line]) => String(line))
      .filter((line) => line.includes('read_model.static_reload_tail_wait_overdue'))
      .map((line) => JSON.parse(line) as { workspaces: string[]; step: string }),
  }
}

/** Counts how many reload steps run at once, across every run of the projector. */
function concurrency(internal: Internal, projector: StaticDeltaProjector) {
  const seen = { active: 0, max: 0, calls: 0 }
  const reload = internal.reloadDescriptors.bind(projector)
  vi.spyOn(internal, 'reloadDescriptors').mockImplementation(async () => {
    seen.active += 1
    seen.calls += 1
    seen.max = Math.max(seen.max, seen.active)
    try { await reload() } finally { seen.active -= 1 }
  })
  return seen
}

describe('the reload-tail fix (1) — a stuck workspace tail does not hold the reload chain', () => {
  it('another workspace\'s owed document is recovered tick after tick, the stuck one costs ONE ceiling', async () => {
    const h = harness({ reloadMs: 20, tailCeilingMs: 300 })
    const warn = vi.spyOn(console, 'warn')
    await h.projector.start()
    // THE CONTROL: with no stuck tail, the boot's recovery reached both.
    expect(new Set(h.reachedIds())).toEqual(new Set([h.owedA, h.owedB]))

    // A zombie: a tail of land-a that never settles; land-b's is healthy.
    h.internal.workspaceTails.set(STUCK, new Promise<void>(() => undefined))
    h.internal.workspaceTails.set(`land-b${NUL}version`, Promise.resolve())
    h.reached.mockClear()
    const parkedAt = Date.now()
    // One ceiling (300 ms) for the first tick that meets it, then ~20 ms per
    // tick: well over five recoveries in 900 ms. Paying the ceiling at every
    // wait (two per tick) would allow at most one; waiting unbounded, none.
    await until(() => h.reached.mock.calls.length >= 5, 900)
    expect(Date.now() - parkedAt).toBeGreaterThanOrEqual(280)
    // land-b only: land-a's owed row is left in the queue while its tail is
    // stuck (its pass would only park behind the zombie, loaded and leased).
    expect(new Set(h.reachedIds())).toEqual(new Set([h.owedB]))

    // Said once, naming the stuck workspace only (land-b's settled tail is not).
    const overdue = h.overdueLogs(warn)
    expect(overdue).toHaveLength(1)
    expect(overdue[0]!.workspaces).toEqual(['land-a/version'])
  })

  it('the paged sweeps leave the stuck workspace out IN SQL, so its rows cannot fill their pages', async () => {
    const h = harness({ reloadMs: 20, tailCeilingMs: 100 })
    await h.projector.start()
    h.internal.workspaceTails.set(STUCK, new Promise<void>(() => undefined))
    await until(() => h.internal.overdueTails.size === 1, 2_000)
    h.statements.length = 0
    await until(() => h.statements.some(({ sql }) => isZeroSweep(sql)), 2_000)
    // The recovery: the stuck workspace as the exclusion's parameters.
    const queue = h.statements.find(({ sql }) => isQueueSelect(sql))!
    expect(queue.params[2]).toEqual(['land-a'])
    expect(queue.params[3]).toEqual(['version'])
    // The orphan-zero sweep: only the other workspace is read.
    const sweep = h.statements.find(({ sql }) => isZeroSweep(sql))!
    expect(sweep.params[0]).toEqual(['land-b'])
  })

  it('a tail that settles after its ceiling is forgotten, and its workspace read again', async () => {
    const h = harness({ reloadMs: 20, tailCeilingMs: 100 })
    await h.projector.start()
    let release!: () => void
    h.internal.workspaceTails.set(STUCK, new Promise<void>((resolve) => { release = resolve }))
    await until(() => h.internal.overdueTails.size === 1, 2_000)
    h.reached.mockClear()
    release()
    await until(() => h.internal.overdueTails.size === 0, 2_000)
    await until(() => h.reachedIds().includes(h.owedA), 2_000)
  })

  it('stop() ends a reload step\'s wait for the tails at once, and that is not an overrun', async () => {
    const h = harness({ reloadMs: 20, tailCeilingMs: 60_000 })
    const warn = vi.spyOn(console, 'warn')
    await h.projector.start()
    h.internal.workspaceTails.set(STUCK, new Promise<void>(() => undefined))
    // A tick is waiting for the zombie (60 s ceiling).
    await until(() => h.internal.tailWaitWakers.size > 0, 2_000)
    await pause(50)
    expect(h.internal.reloadRunsInFlight).toBeGreaterThan(0)
    await h.projector.stop()
    // Without the wake it would stay in that wait for the whole ceiling.
    await until(() => h.internal.reloadRunsInFlight === 0, 1_000)
    expect(h.internal.tailWaitWakers.size).toBe(0)
    expect(h.internal.overdueTails.size).toBe(0)
    expect(h.overdueLogs(warn)).toHaveLength(0)
  })

  it('a tick a stop() landed in does not START a tail wait (queue empty, zombie arriving late)', async () => {
    const h = harness({ reloadMs: 20, tailCeilingMs: 60_000, emptyQueue: true })
    await h.projector.start()
    h.parkQueue()
    await until(() => h.isParked(), 2_000)
    await h.projector.stop()
    h.internal.workspaceTails.set(STUCK, new Promise<void>(() => undefined))
    h.release()
    await until(() => h.internal.reloadRunsInFlight === 0, 1_000)
  })

  it('no waker is left behind by the waits of healthy ticks', async () => {
    const h = harness({ reloadMs: 10, tailCeilingMs: 60_000 })
    await h.projector.start()
    h.internal.workspaceTails.set(`land-b${NUL}version`, Promise.resolve())
    const before = h.statements.filter(({ sql }) => isQueueSelect(sql)).length
    await until(() => h.statements.filter(({ sql }) => isQueueSelect(sql)).length >= before + 5, 2_000)
    // At most the one wait in flight at this instant.
    expect(h.internal.tailWaitWakers.size).toBeLessThanOrEqual(1)
  })
})

describe('the reload-tail fix (2) — stop() then start() in the same process', () => {
  it('start() waits for the tick a stop() past its drain ceiling left in flight: never two reloads at once', async () => {
    const h = harness({ reloadMs: 20, tailCeilingMs: 60_000 })
    await h.projector.start()
    const seen = concurrency(h.internal, h.projector)

    // The next tick parks on its first statement.
    h.parkBackfill()
    await until(() => h.isParked(), 2_000)
    // The drain passes its 50 ms ceiling (the tick is still parked)…
    await h.projector.stop()
    expect(seen.active).toBe(1)
    // …and the process starts the projector again.
    let started = false
    const starting = h.projector.start().then(() => { started = true })
    await pause(100)
    // LIVENESS of the question: the old tick is really still in flight.
    expect(h.isParked()).toBe(true)
    expect(seen.max).toBe(1)
    expect(started).toBe(false)

    h.reached.mockClear()
    h.release()
    await starting
    // The new run's own reload ran, after the old tick: the start did happen.
    expect(seen.calls).toBe(2)
    expect(seen.max).toBe(1)
    // And the old tick, released, ended at its guards (`stopped` was still
    // true): the recoveries are the new run's (one per document).
    expect(h.reached).toHaveBeenCalledTimes(2)
  })

  it('a stop() landing INSIDE start()\'s own steps, then start(): never two reloads at once, one pair of intervals', async () => {
    const h = harness({ reloadMs: 20, tailCeilingMs: 60_000 })
    const seen = concurrency(h.internal, h.projector)
    const intervals = vi.spyOn(globalThis, 'setInterval')
    const reloadIntervals = () => intervals.mock.calls.filter(([, ms]) => ms === 20).length
    // The first start parks on its first statement.
    h.parkBackfill()
    const first = h.projector.start()
    await until(() => h.isParked(), 2_000)
    // No stop() waits for a start(): this one returns at once.
    await h.projector.stop()
    let started = false
    const second = h.projector.start().then(() => { started = true })
    await pause(100)
    expect(h.isParked()).toBe(true)
    expect(seen.max).toBe(1)
    expect(started).toBe(false)
    h.release()
    await first
    await second
    expect(seen.calls).toBe(2)
    expect(seen.max).toBe(1)
    // The first start met `stopped` and armed nothing; the second armed one.
    expect(reloadIntervals()).toBe(1)
    expect(h.internal.stopped).toBe(false)
  })

  it('two start()s waiting together run one after the other', async () => {
    const h = harness({ reloadMs: 20, tailCeilingMs: 60_000 })
    await h.projector.start()
    const seen = concurrency(h.internal, h.projector)
    h.parkBackfill()
    await until(() => h.isParked(), 2_000)
    await h.projector.stop()
    const intervals = vi.spyOn(globalThis, 'setInterval')
    const cleared = vi.spyOn(globalThis, 'clearInterval')
    const both = Promise.all([h.projector.start(), h.projector.start()])
    await pause(50)
    h.release()
    await both
    expect(seen.max).toBe(1)
    expect(seen.calls).toBe(3)
    // Both ran, each arming the reload interval; the first one's is cleared
    // by the second, or it would outlive every stop().
    const armed = intervals.mock.results
      .filter((_, index) => intervals.mock.calls[index]![1] === 20)
      .map((result) => result.value as unknown)
    expect(armed).toHaveLength(2)
    expect(cleared.mock.calls.some(([handle]) => handle === armed[0])).toBe(true)
  })

  it('a start() a stop() landed in leaves no Repo listener behind', async () => {
    const h = harness({ reloadMs: 20, tailCeilingMs: 60_000 })
    const listeners = () => h.repo.listenerCount('document')
    const before = listeners()
    h.parkBackfill()
    const first = h.projector.start()
    await until(() => h.isParked(), 2_000)
    await h.projector.stop()
    h.release()
    await first
    expect(listeners()).toBe(before)
  })

  it('a stop() landing while start()s wait cancels every one of them: nothing of a new run starts', async () => {
    const h = harness({ reloadMs: 20, tailCeilingMs: 60_000 })
    await h.projector.start()
    h.parkBackfill()
    await until(() => h.isParked(), 2_000)
    await h.projector.stop()
    const starting = Promise.all([h.projector.start(), h.projector.start()])
    await pause(20)
    await h.projector.stop()
    h.release()
    await starting
    h.statements.length = 0
    h.reached.mockClear()
    await pause(150)
    // No reload interval, no recovery: the cancelled starts armed nothing.
    expect(h.statements.filter(({ sql }) => isDescriptorSelect(sql))).toHaveLength(0)
    expect(h.reached).not.toHaveBeenCalled()
    expect(h.internal.stopped).toBe(true)
    expect(h.internal.reloadTimer).toBeNull()
    expect(h.internal.watchTimer).toBeNull()
  })

  it('a tick released after stop() loads no control document', async () => {
    const h = harness({ reloadMs: 20, tailCeilingMs: 60_000, withRoot: true })
    const find = vi.spyOn(h.repo, 'find')
    await h.projector.start()
    // THE CONTROL: the start's own hydration loads the root.
    expect(find.mock.calls.some(([url]) => String(url).includes(h.root!))).toBe(true)
    h.parkBackfill()
    await until(() => h.isParked(), 2_000)
    await h.projector.stop()
    find.mockClear()
    h.release()
    await until(() => h.internal.reloadRunsInFlight === 0, 2_000)
    expect(find).not.toHaveBeenCalled()
  })

  it('with a zombie tail in place, a stop() past its ceiling then a start() still completes', async () => {
    const h = harness({ reloadMs: 20, tailCeilingMs: 300 })
    await h.projector.start()
    h.internal.workspaceTails.set(STUCK, new Promise<void>(() => undefined))
    // A tick is waiting for the zombie (its hydration step).
    await until(() => h.internal.tailWaitWakers.size > 0, 2_000)
    await h.projector.stop()
    h.reached.mockClear()
    const startedAt = Date.now()
    await h.projector.start()
    // Bounded: the old tick stopped waiting at the stop, and the new run's
    // waits pay the ceiling at most once (the zombie is then skipped).
    expect(Date.now() - startedAt).toBeLessThan(1_500)
    expect(h.reachedIds()).toEqual([h.owedB])
  })
})
