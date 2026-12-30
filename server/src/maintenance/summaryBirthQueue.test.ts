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
 * the born-summary runner's DECISIONS, against an in-memory store
 * that keeps the SQL store's fencing (`summaryBirthQueue.integration.test.ts`
 * runs the real statements on PostgreSQL). What each unit does from what it
 * reads — never from what a previous run remembered. Deadlines are advanced
 * by LITERALS, never by the constant under test.
 */

import { describe, expect, it } from 'vitest'
import type { WorkspaceKey } from '../readModel/projector.js'
import type { SummaryFlagRepairReport, SummaryPromotionReport } from './promoteSummaryWorkspace.js'
import {
  SUMMARY_BIRTH_GIVE_UP_MS,
  SUMMARY_BIRTH_LEASE_MS,
  SUMMARY_BIRTH_MAX_ATTEMPTS,
  SUMMARY_BIRTH_MAX_BACKOFF_MS,
  SUMMARY_BIRTH_NEVER_GIVEN_UP,
  SUMMARY_BIRTH_RENEW_MS,
  SUMMARY_BIRTH_RETRY_MS,
  SUMMARY_BIRTH_WAITED,
  SummaryBirthNotReadyError,
  classifyBirthRefusal,
  createSummaryBirthQueue,
  summaryBirthQueueEnabled,
  type SummaryBirthClaim,
  type SummaryBirthFinish,
  type SummaryBirthQueueDeps,
  type SummaryBirthStore,
} from './summaryBirthQueue.js'

const KEY: WorkspaceKey = { landscapeId: 'L1', versionId: 'V1' }
const OTHER: WorkspaceKey = { landscapeId: 'L2', versionId: 'V2' }
const TEN_MINUTES = 600_000

interface Row {
  workspace: WorkspaceKey
  state: string
  claimedBy: string | null
  claimedUntil: number | null
  generation: number
  runs: number
  attempts: number
  lastError: string | null
  requestedAt: number
  firstClaimedAt: number | null
  finishes: SummaryBirthFinish[]
}

/** The SQL store's semantics in memory: claimable = pending and unheld; every
 * write fenced on the claim's generation (and the cell, where SQL checks it).
 * Every call yields to the event loop first, like a real query. */
function memoryStore(cellId: string, clock: { now: number }, leaseMs = 60_000) {
  const rows = new Map<string, Row>()
  const calls = { renew: 0, releaseOwn: 0, release: 0, finish: 0 }
  let staticSource: string | null = null
  let staticReadFails = false
  const tickle = () => new Promise((resolve) => setImmediate(resolve))
  const add = (workspace: WorkspaceKey, requestedAt = clock.now) => {
    rows.set(workspace.versionId, {
      workspace, state: 'pending', claimedBy: null, claimedUntil: null, generation: 0, runs: 0, attempts: 0,
      lastError: null, requestedAt, firstClaimedAt: null, finishes: [],
    })
  }
  const claimable = (row: Row) => row.state === 'pending' && (row.claimedUntil === null || row.claimedUntil < clock.now)
  const store: SummaryBirthStore = {
    candidates: async (limit) => { await tickle(); return [...rows.values()].filter(claimable).slice(0, limit).map((row) => row.workspace) },
    claim: async (workspace) => {
      await tickle()
      const row = rows.get(workspace.versionId)
      if (!row || !claimable(row)) return null
      row.claimedBy = cellId
      row.claimedUntil = clock.now + leaseMs
      row.generation += 1
      row.runs += 1
      row.firstClaimedAt ??= clock.now
      return {
        workspace, name: 'Entreprise', orgId: 'org-1', requestedBy: 'user-paul', requestedAt: new Date(row.requestedAt),
        generation: String(row.generation), runs: row.runs, attempts: row.attempts,
        requestAgeMs: clock.now - row.requestedAt, firstClaimAgeMs: clock.now - row.firstClaimedAt,
      }
    },
    renew: async (claim) => {
      calls.renew += 1
      await tickle()
      const row = rows.get(claim.workspace.versionId)!
      if (row.state !== 'pending' || String(row.generation) !== claim.generation || row.claimedBy !== cellId) return false
      row.claimedUntil = clock.now + leaseMs
      return true
    },
    release: async (claim, { reason, retryAfterMs, counted }) => {
      calls.release += 1
      await tickle()
      const row = rows.get(claim.workspace.versionId)!
      if (row.state !== 'pending' || String(row.generation) !== claim.generation || row.claimedBy !== cellId) return
      row.claimedBy = null
      row.claimedUntil = clock.now + retryAfterMs
      row.lastError = reason
      row.attempts += counted ? 1 : 0
    },
    finish: async (claim, finish) => {
      calls.finish += 1
      await tickle()
      const row = rows.get(claim.workspace.versionId)!
      if (row.state !== 'pending' || String(row.generation) !== claim.generation) return false
      row.state = finish.state
      row.claimedBy = null
      row.claimedUntil = null
      row.finishes.push(finish)
      return true
    },
    staticSource: async () => {
      await tickle()
      if (staticReadFails) throw new Error('static read failed')
      return staticSource
    },
    releaseOwnClaims: async () => {
      calls.releaseOwn += 1
      let released = 0
      for (const row of rows.values()) {
        if (row.claimedBy === cellId && row.state === 'pending') {
          row.claimedBy = null
          row.claimedUntil = null
          released += 1
        }
      }
      return released
    },
  }
  return {
    store, rows, calls, add,
    setStatic: (value: string | null) => { staticSource = value },
    failStaticRead: (fails: boolean) => { staticReadFails = fails },
  }
}

function promotion(blockers: string[], applied = false): SummaryPromotionReport {
  return {
    workspace: KEY, rootUrl: 'automerge:root', mode: 'apply',
    blockers: blockers.map((code) => ({ code, detail: code })) as SummaryPromotionReport['blockers'],
    overridden: [], witnesses: {} as SummaryPromotionReport['witnesses'], plan: null,
    applied: applied ? { writeHeadUrl: 'automerge:head', allowListSize: 7, staticSource: 'promoted', fenceWaitMs: 15_000, diagramCount: 0 } : null,
  }
}

function repairReport(blockers: string[], applied = false): SummaryFlagRepairReport {
  return {
    workspace: KEY, rootUrl: 'automerge:root', mode: 'apply',
    blockers: blockers.map((code) => ({ code, detail: code })) as SummaryFlagRepairReport['blockers'],
    witnesses: {
      staticSource: 'promoted', registrySummaryOnly: !applied && blockers.includes('not-hybrid'), rootWriteHeadUrl: 'automerge:head',
      allowListSize: 7, admittedDocuments: 7, writeHeadKind: 'registry-shard', diagramCount: 0,
    },
    plan: null,
    applied: applied ? { writeHeadUrl: 'automerge:head', adoptedFromAllowList: true, diagramCount: 0 } : null,
  }
}

function harness(overrides: Partial<SummaryBirthQueueDeps> = {}, opts: { owned?: WorkspaceKey[] } = {}) {
  const clock = { now: 1_000_000 }
  const memory = memoryStore('cell-a', clock)
  const owned = new Set((opts.owned ?? [KEY]).map((key) => key.versionId))
  const seen = { prepare: 0, promote: 0, repair: 0, durable: 0 }
  const lines: string[] = []
  const deps: SummaryBirthQueueDeps = {
    store: memory.store,
    owns: (workspace) => owned.has(workspace.versionId),
    killSwitch: () => true,
    cellId: 'cell-a',
    now: () => clock.now,
    prepare: async () => { seen.prepare += 1 },
    promote: async () => { seen.promote += 1; return promotion([], true) },
    repair: async () => { seen.repair += 1; return repairReport(['not-hybrid']) },
    confirmDurable: async () => { seen.durable += 1 },
    log: (line) => lines.push(line),
    warn: (line) => lines.push(line),
    ...overrides,
  }
  return { clock, memory, seen, lines, owned, queue: createSummaryBirthQueue(deps) }
}

const quietErrors = async <T>(run: () => Promise<T>): Promise<{ value: T; errors: number }> => {
  let errors = 0
  const original = console.error
  console.error = () => { errors += 1 }
  try {
    return { value: await run(), errors }
  } finally {
    console.error = original
  }
}

describe('the constants, pinned by literals', () => {
  it('lease, renewal, pause, attempts, deadlines', () => {
    expect(SUMMARY_BIRTH_LEASE_MS).toBe(60_000)
    expect(SUMMARY_BIRTH_RENEW_MS).toBe(15_000)
    // A renewal must land several times inside one lease, or a healthy long
    // run loses its row to another cell.
    expect(SUMMARY_BIRTH_RENEW_MS * 3).toBeLessThanOrEqual(SUMMARY_BIRTH_LEASE_MS)
    expect(SUMMARY_BIRTH_RETRY_MS).toBe(2_000)
    expect(SUMMARY_BIRTH_MAX_ATTEMPTS).toBe(5)
    expect(SUMMARY_BIRTH_GIVE_UP_MS).toBe(TEN_MINUTES)
    expect(SUMMARY_BIRTH_MAX_BACKOFF_MS).toBe(300_000)
  })
  it('the queue is ON unless switched off by name', () => {
    expect(summaryBirthQueueEnabled({})).toBe(true)
    expect(summaryBirthQueueEnabled({ SUMMARY_BIRTH_QUEUE: '' })).toBe(true)
    expect(summaryBirthQueueEnabled({ SUMMARY_BIRTH_QUEUE: 'on' })).toBe(true)
    expect(summaryBirthQueueEnabled({ SUMMARY_BIRTH_QUEUE: 'off' })).toBe(false)
    expect(summaryBirthQueueEnabled({ SUMMARY_BIRTH_QUEUE: ' OFF ' })).toBe(false)
  })
})

describe('classifyBirthRefusal — what a birth waits out, never overrides', () => {
  it('is pinned as sets', () => {
    expect([...SUMMARY_BIRTH_NEVER_GIVEN_UP].sort()).toEqual(['already-summary', 'promotion-in-flight'])
    expect([...SUMMARY_BIRTH_WAITED].sort()).toEqual([
      'already-summary', 'claim-coverage-missing', 'peers-connected', 'projector-instance-mismatch',
      'promotion-in-flight', 'quiesce-unproven', 'read-model-not-caught-up', 'read-model-not-sealed',
      'witness-moved',
    ])
  })
  it('classifies', () => {
    expect(classifyBirthRefusal(['read-model-not-caught-up', 'read-model-not-sealed'])).toBe('wait')
    expect(classifyBirthRefusal(['peers-connected'])).toBe('wait')
    expect(classifyBirthRefusal(['claim-coverage-missing'])).toBe('wait')
    // a document admitted before the mark. The next run lists it.
    expect(classifyBirthRefusal(['witness-moved'])).toBe('wait')
    expect(classifyBirthRefusal(['promotion-in-flight'])).toBe('never-give-up')
    expect(classifyBirthRefusal(['already-summary', 'read-model-not-caught-up'])).toBe('never-give-up')
    expect(classifyBirthRefusal(['fsck-not-clean'])).toBe('refuse')
    expect(classifyBirthRefusal(['promotion-in-flight', 'fsck-not-clean'])).toBe('refuse')
    expect(classifyBirthRefusal([])).toBe('refuse')
  })
})

describe('the born-summary runner — who runs it', () => {
  it('claims and runs only what THIS cell owns; another owner\'s row is not even claimed', async () => {
    const h = harness({}, { owned: [KEY] })
    h.memory.add(KEY)
    h.memory.add(OTHER)
    const tick = await h.queue.tick()
    expect(tick.units).toEqual([expect.objectContaining({ workspace: KEY, result: 'finished', state: 'applied', via: 'promote' })])
    expect(h.memory.rows.get('V2')).toMatchObject({ state: 'pending', runs: 0, claimedBy: null })
  })
  it('the kill switch stops it before anything is read, and mid-window before the next claim', async () => {
    const off = harness({ killSwitch: () => false })
    off.memory.add(KEY)
    expect(await off.queue.tick()).toMatchObject({ ran: false, refused: 'kill_switch' })
    expect(off.memory.rows.get('V1')!.runs).toBe(0)
    let reads = 0
    const mid = harness({ killSwitch: () => (reads += 1) <= 2 }, { owned: [KEY, OTHER] })
    mid.memory.add(KEY)
    mid.memory.add(OTHER)
    const tick = await mid.queue.tick()
    expect(tick.units).toHaveLength(1)
    expect(mid.memory.rows.get('V2')!.runs).toBe(0)
  })
  it('a row whose ownership moved between the candidate list and the run is handed back, uncounted', async () => {
    let calls = 0
    const h = harness({ owns: () => (calls += 1) === 1 })
    h.memory.add(KEY)
    const tick = await h.queue.tick()
    expect(tick.units).toEqual([{ workspace: KEY, result: 'not-owned' }])
    expect(h.memory.rows.get('V1')).toMatchObject({ state: 'pending', attempts: 0, claimedBy: null, claimedUntil: h.clock.now })
    expect(h.seen.promote).toBe(0)
  })
  it('one tick at a time: a second tick while one runs is refused, and drain() waits for it', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const h = harness({ promote: async () => { await gate; return promotion([], true) } })
    h.memory.add(KEY)
    const first = h.queue.tick()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(await h.queue.tick()).toMatchObject({ ran: false, refused: 'tick_in_flight' })
    let drained = false
    const draining = h.queue.drain().then(() => { drained = true })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(drained).toBe(false)
    release()
    await first
    await draining
    expect(drained).toBe(true)
    expect(h.memory.rows.get('V1')!.state).toBe('applied')
  })
})

describe('the born-summary runner — the promotion path (no static row)', () => {
  it('never asks the primitive to override the quiesce', async () => {
    const options: unknown[] = []
    const h = harness({ promote: async (_key, opts) => { options.push(opts); return promotion([], true) } })
    h.memory.add(KEY)
    await h.queue.tick()
    expect(options).toEqual([{ allowConnectedPeers: false }])
  })
  it('attaches the projector, applies once, and finishes the row with ONE audit line by the requester', async () => {
    const h = harness()
    h.memory.add(KEY, h.clock.now - 4_000)
    await h.queue.tick()
    const row = h.memory.rows.get('V1')!
    expect(row.state).toBe('applied')
    expect(h.seen).toEqual({ prepare: 1, promote: 1, repair: 0, durable: 0 })
    expect(row.finishes).toHaveLength(1)
    expect(row.finishes[0].audit).toMatchObject({
      actorUserId: 'user-paul', orgId: 'org-1', action: 'platform.create-summary-workspace', targetId: 'L1/V1',
      detail: { outcome: 'applied', via: 'promote', runs: 1, cellId: 'cell-a', writeHeadUrl: 'automerge:head', fenceWaitMs: 15_000, elapsedMs: 4_000 },
    })
    // Finished: nothing is claimed again.
    expect((await h.queue.tick()).units).toEqual([])
    expect(h.seen.promote).toBe(1)
  })
  it('every unit hands its row back EXACTLY once (awaited, never raced by the finally)', async () => {
    const promotes = [
      async () => promotion(['read-model-not-caught-up']),
      async () => promotion(['peers-connected']),
      async () => promotion(['promotion-in-flight']),
      async () => promotion(['already-summary']),
      async () => promotion(['fsck-not-clean']),
      async () => promotion([]),
      async () => { throw new Error('boom') },
      async () => { throw new SummaryBirthNotReadyError('warming') },
      async () => promotion([], true),
    ]
    for (const promote of promotes) {
      const h = harness({ promote })
      h.memory.add(KEY)
      await quietErrors(() => h.queue.tick())
      expect(h.memory.calls.release + h.memory.calls.finish).toBe(1)
    }
    const repairs = [
      async () => repairReport([], true),
      async () => repairReport(['not-hybrid']),
      async () => repairReport(['lifecycle-in-flight']),
      async () => repairReport(['write-head-ambiguous']),
      async () => { throw new Error('boom') },
    ]
    for (const repair of repairs) {
      const h = harness({ repair })
      h.memory.add(KEY)
      h.memory.setStatic('promoted')
      await quietErrors(() => h.queue.tick())
      expect(h.memory.calls.release + h.memory.calls.finish).toBe(1)
    }
    const notOwned = harness({ owns: (() => { let n = 0; return () => (n += 1) === 1 })() })
    notOwned.memory.add(KEY)
    await notOwned.queue.tick()
    expect(notOwned.memory.calls.release).toBe(1)
  })
  it('waited refusals are retried after the pause, uncounted, until 10 minutes FROM THE FIRST CLAIM — then refused', async () => {
    const h = harness({ promote: async () => promotion(['read-model-not-caught-up']) })
    // Requested long ago (the queue was off, the owner down): no effect.
    h.memory.add(KEY, h.clock.now - 3 * TEN_MINUTES)
    expect((await h.queue.tick()).units[0]).toMatchObject({ result: 'retry', counted: false })
    expect(h.memory.rows.get('V1')).toMatchObject({ state: 'pending', attempts: 0, claimedUntil: h.clock.now + 2_000 })
    // Held back: not claimable before the pause ends.
    expect((await h.queue.tick()).units).toEqual([])
    h.clock.now += 2_001
    expect((await h.queue.tick()).units[0]).toMatchObject({ result: 'retry' })
    h.clock.now += TEN_MINUTES - 10_000
    expect((await h.queue.tick()).units[0]).toMatchObject({ result: 'retry' })
    h.clock.now += 10_001
    const last = await h.queue.tick()
    expect(last.units[0]).toMatchObject({ result: 'finished', state: 'refused' })
    expect(h.memory.rows.get('V1')!.finishes[0].outcome).toMatchObject({ reason: expect.stringContaining('refused: read-model-not-caught-up') })
  })
  it('the quiesce is WAITED for, never overridden, and refuses only past the deadline', async () => {
    const h = harness({ promote: async () => promotion(['peers-connected']) })
    h.memory.add(KEY)
    expect((await h.queue.tick()).units[0]).toMatchObject({ result: 'retry', counted: false })
    h.clock.now += TEN_MINUTES + 1
    expect((await h.queue.tick()).units[0]).toMatchObject({ result: 'finished', state: 'refused' })
  })
  it('another door in flight, or a static row appearing, is NEVER given up', async () => {
    const inFlight = harness({ promote: async () => promotion(['promotion-in-flight']) })
    inFlight.memory.add(KEY)
    await inFlight.queue.tick()
    inFlight.clock.now += TEN_MINUTES * 3
    expect((await inFlight.queue.tick()).units[0]).toMatchObject({ result: 'retry', counted: false })
    expect(inFlight.memory.rows.get('V1')!.state).toBe('pending')
    // A static row appeared (another door won): never refused — the next
    // unit reads it and records the completion.
    const appeared = harness({ promote: async () => { appeared.memory.setStatic('promoted'); return promotion(['already-summary']) } })
    appeared.memory.add(KEY)
    appeared.clock.now += TEN_MINUTES * 3
    expect((await appeared.queue.tick()).units[0]).toMatchObject({ result: 'retry', counted: false })
    appeared.clock.now += 2_001
    expect((await appeared.queue.tick()).units[0]).toMatchObject({ result: 'finished', state: 'applied', via: 'already-complete' })
  })
  it('`already-summary` with NO static row is counted and backed off, not hammered', async () => {
    const h = harness({ promote: async () => promotion(['already-summary']) })
    h.memory.add(KEY)
    const { value, errors } = await quietErrors(() => h.queue.tick())
    expect(value.units[0]).toMatchObject({ result: 'retry', counted: true })
    expect(h.memory.rows.get('V1')!.claimedUntil).toBe(h.clock.now + 4_000)
    expect(errors).toBe(1)
  })
  it('a real refusal ends the birth ORDINARY with its reason — when nothing static was committed', async () => {
    const h = harness({ promote: async () => promotion(['fsck-not-clean']) })
    h.memory.add(KEY)
    expect((await h.queue.tick()).units[0]).toMatchObject({ result: 'finished', state: 'refused', recorded: true })
    expect(h.memory.rows.get('V1')!.finishes[0].audit.detail).toMatchObject({ outcome: 'refused', blockers: ['fsck-not-clean'] })
  })
  it('…but a refusal that finds a static row is NOT refused: handed back for the hybrid branch', async () => {
    const h = harness({ promote: async () => { h.memory.setStatic('promoted'); return promotion(['fsck-not-clean']) } })
    h.memory.add(KEY)
    expect((await h.queue.tick()).units[0]).toMatchObject({ result: 'retry' })
    expect(h.memory.rows.get('V1')!.state).toBe('pending')
  })
  it('an apply that changed nothing and named no blocker is refused, never read as applied', async () => {
    const h = harness({ promote: async () => promotion([]) })
    h.memory.add(KEY)
    expect((await h.queue.tick()).units[0]).toMatchObject({ result: 'finished', state: 'refused' })
  })
})

describe('the born-summary runner — the static row is the truth (resume after a kill)', () => {
  it('HYBRID (static row, root not flipped): the repair door finishes it, nothing is promoted again', async () => {
    const h = harness({ repair: async () => repairReport([], true) })
    h.memory.add(KEY)
    h.memory.setStatic('promoted')
    expect((await h.queue.tick()).units[0]).toMatchObject({ result: 'finished', state: 'applied', via: 'repair' })
    expect(h.seen.promote).toBe(0)
    expect(h.seen.prepare).toBe(0)
  })
  it('COMPLETED but unrecorded: made DURABLE first, then recorded as applied, once', async () => {
    const order: string[] = []
    const h = harness({ confirmDurable: async () => { order.push('durable') } })
    const finish = h.memory.store.finish
    h.memory.store.finish = async (claim, args) => { order.push('finish'); return finish(claim, args) }
    h.memory.add(KEY)
    h.memory.setStatic('promoted')
    expect((await h.queue.tick()).units[0]).toMatchObject({ result: 'finished', state: 'applied', via: 'already-complete' })
    expect(order).toEqual(['durable', 'finish'])
    expect(h.seen.promote).toBe(0)
    expect(h.memory.rows.get('V1')!.finishes).toHaveLength(1)
  })
  it('a root that cannot be made durable is NOT recorded complete', async () => {
    const h = harness({ confirmDurable: async () => { throw new Error('flush refused') } })
    h.memory.add(KEY)
    h.memory.setStatic('promoted')
    expect((await h.queue.tick()).units[0]).toMatchObject({ result: 'retry', counted: true })
    expect(h.memory.rows.get('V1')!.state).toBe('pending')
  })
  it('another lifecycle door in flight, or a moved witness: waits, uncounted', async () => {
    for (const code of ['lifecycle-in-flight', 'witness-moved']) {
      const h = harness({ repair: async () => repairReport([code]) })
      h.memory.add(KEY)
      h.memory.setStatic('promoted')
      expect((await h.queue.tick()).units[0]).toMatchObject({ result: 'retry', counted: false })
      expect(h.memory.rows.get('V1')!.claimedUntil).toBe(h.clock.now + 2_000)
    }
  })
  it('a hybrid workspace whose repair is refused is NEVER given up — still owed, backed off (2^n, capped), counted', async () => {
    const h = harness({ repair: async () => repairReport(['write-head-ambiguous']), maxAttempts: 2 })
    h.memory.add(KEY)
    h.memory.setStatic('promoted')
    const pauses: number[] = []
    const { errors } = await quietErrors(async () => {
      for (let round = 0; round < 10; round += 1) {
        expect((await h.queue.tick()).units[0]).toMatchObject({ result: 'retry', counted: true })
        pauses.push(h.memory.rows.get('V1')!.claimedUntil! - h.clock.now)
        h.clock.now += 400_000
      }
    })
    expect(pauses).toEqual([4_000, 8_000, 16_000, 32_000, 64_000, 128_000, 256_000, 300_000, 300_000, 300_000])
    expect(h.memory.rows.get('V1')).toMatchObject({ state: 'pending', attempts: 10 })
    expect(errors).toBe(10)
  })
})

describe('the born-summary runner — failures', () => {
  it('a thrown step is counted and backed off; given up as `failed` only past BOTH the count and 10 minutes', async () => {
    const h = harness({ promote: async () => { throw new Error('boom') }, maxAttempts: 3 })
    h.memory.add(KEY)
    for (let round = 0; round < 5; round += 1) {
      expect((await h.queue.tick()).units[0]).toMatchObject({ result: 'retry', counted: true })
      h.clock.now += 70_000
    }
    expect(h.memory.rows.get('V1')!.state).toBe('pending')
    h.clock.now += TEN_MINUTES
    expect((await h.queue.tick()).units[0]).toMatchObject({ result: 'finished', state: 'failed' })
    expect(h.memory.rows.get('V1')!.finishes[0].outcome).toMatchObject({ reason: 'gave up after 6 failed run(s): boom' })
  })
  it('…never `failed` with a static row present, nor when the static row cannot be read', async () => {
    const present = harness({ repair: async () => { throw new Error('boom') }, maxAttempts: 1 })
    present.memory.add(KEY)
    present.memory.setStatic('promoted')
    present.clock.now += TEN_MINUTES * 2
    expect((await present.queue.tick()).units[0]).toMatchObject({ result: 'retry', counted: true })
    const unreadable = harness({ promote: async () => { unreadable.memory.failStaticRead(true); throw new Error('boom') }, maxAttempts: 1 })
    unreadable.memory.add(KEY, unreadable.clock.now)
    unreadable.memory.rows.get('V1')!.firstClaimedAt = unreadable.clock.now - TEN_MINUTES * 2
    expect((await unreadable.queue.tick()).units[0]).toMatchObject({ result: 'retry', counted: true })
    expect(unreadable.memory.rows.get('V1')!.state).toBe('pending')
  })
  it('an ownership loss, a lost lease or a not-ready process is handed back UNCOUNTED', async () => {
    class OwnershipLost extends Error {}
    const lost = harness({ prepare: async () => { throw new OwnershipLost('not owned') }, isOwnershipError: (e) => e instanceof OwnershipLost })
    lost.memory.add(KEY)
    expect((await lost.queue.tick()).units[0]).toMatchObject({ result: 'retry', counted: false })
    let owned = true
    const moved = harness({ owns: () => owned, promote: async () => { owned = false; throw new Error('handles evicted') } })
    moved.memory.add(KEY)
    expect((await moved.queue.tick()).units[0]).toMatchObject({ result: 'retry', counted: false })
    const warming = harness({ promote: async () => { throw new SummaryBirthNotReadyError('warming up') }, maxAttempts: 1 })
    warming.memory.add(KEY)
    expect((await warming.queue.tick()).units[0]).toMatchObject({ result: 'retry', counted: false })
    expect(warming.memory.rows.get('V1')).toMatchObject({ state: 'pending', attempts: 0 })
  })
  it('a finish that finds the row already moved records NOTHING a second time', async () => {
    const h = harness({
      promote: async () => {
        // Another run (the lease lapsed and another cell took it) finished it.
        h.memory.rows.get('V1')!.state = 'applied'
        return promotion([], true)
      },
    })
    h.memory.add(KEY)
    expect((await h.queue.tick()).units[0]).toMatchObject({ result: 'finished', recorded: false })
    expect(h.memory.rows.get('V1')!.finishes).toHaveLength(0)
  })
  it('a hand-back that throws: the finally hands back, the tick goes on, the failure is not a counted run', async () => {
    const h = harness({ promote: async () => promotion(['read-model-not-caught-up']) }, { owned: [KEY, OTHER] })
    h.memory.add(KEY)
    h.memory.add(OTHER)
    const release = h.memory.store.release
    let failures = 0
    h.memory.store.release = async (claim: SummaryBirthClaim, args) => {
      if (failures++ === 0) throw new Error('db blip')
      return release(claim, args)
    }
    const tick = await h.queue.tick()
    expect(tick.units[0]).toMatchObject({ workspace: KEY, result: 'retry', reason: expect.stringContaining('db blip') })
    expect(tick.units[1]).toMatchObject({ workspace: OTHER, result: 'retry' })
    expect(h.memory.rows.get('V1')).toMatchObject({ claimedBy: null, attempts: 0 })
  })
  it('a finish that throws (the audit insert failed) leaves the row OWED and uncounted, never half-recorded', async () => {
    const h = harness()
    h.memory.add(KEY)
    h.memory.store.finish = async () => { throw new Error('audit_log unavailable') }
    const tick = await h.queue.tick()
    expect(tick.units[0]).toMatchObject({ result: 'retry', reason: expect.stringContaining('audit_log unavailable') })
    expect(h.memory.rows.get('V1')).toMatchObject({ state: 'pending', claimedBy: null, attempts: 0 })
  })
})

describe('the born-summary runner — the lease', () => {
  it('a long run renews its claim while it works, and the heartbeat stops with the unit', async () => {
    const h = harness({
      renewMs: 5,
      promote: async () => {
        await new Promise((resolve) => setTimeout(resolve, 60))
        return promotion([], true)
      },
    })
    h.memory.add(KEY)
    await h.queue.tick()
    expect(h.memory.calls.renew).toBeGreaterThanOrEqual(3)
    expect(h.memory.rows.get('V1')!.state).toBe('applied')
    const after = h.memory.calls.renew
    await new Promise((resolve) => setTimeout(resolve, 40))
    expect(h.memory.calls.renew).toBe(after)
  })
  it('resume() hands back the rows this cell id held before it restarted', async () => {
    const h = harness({ promote: async () => promotion(['read-model-not-caught-up']) })
    h.memory.add(KEY)
    const row = h.memory.rows.get('V1')!
    // What a kill -9 leaves: claimed by this cell, lease far in the future.
    row.claimedBy = 'cell-a'
    row.claimedUntil = h.clock.now + 60_000
    expect((await h.queue.tick()).units).toEqual([])
    expect(await h.queue.resume()).toBe(1)
    expect((await h.queue.tick()).units).toHaveLength(1)
  })
  it('a row another cell holds is left alone until its lease lapses', async () => {
    const h = harness()
    h.memory.add(KEY)
    const row = h.memory.rows.get('V1')!
    row.claimedBy = 'cell-b'
    row.claimedUntil = h.clock.now + 60_000
    expect(await h.queue.resume()).toBe(0)
    expect((await h.queue.tick()).units).toEqual([])
    h.clock.now += 60_001
    expect((await h.queue.tick()).units[0]).toMatchObject({ result: 'finished', state: 'applied' })
  })
})
