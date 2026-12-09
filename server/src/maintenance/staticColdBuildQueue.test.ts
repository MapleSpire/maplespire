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
 * the static cold build queue's policy, against a fake seam (the
 * real `dueWork.ts` statements are covered by `dueWork.integration.test.ts`
 * and driven through this queue, the coordinator and the real build by
 * `readModel/staticColdBuild.integration.test.ts`).
 */

import { describe, expect, it } from 'vitest'
import type { DueWorkClaim } from './dueWork.js'
import {
  createStaticColdBuildQueue,
  STATIC_COLD_BUILD_JOB,
  staticColdBuildQueueEnabled,
  type StaticColdBuildPassOutcome,
  type StaticColdBuildQueueSeam,
  type StaticColdBuildWorkspace,
} from './staticColdBuildQueue.js'
import { MAINTENANCE_JOBS, WORKSPACE_KEYABLE_JOBS } from './coordinator.js'

const A = { landscapeId: 'l', versionId: 'a' }
const B = { landscapeId: 'l', versionId: 'b' }
const ORDINARY = { landscapeId: 'l', versionId: 'ordinary' }

function fakeSeam(options: { attempts?: number } = {}) {
  const calls: string[] = []
  const rows = new Map<string, StaticColdBuildWorkspace>()
  const seam: StaticColdBuildQueueSeam = {
    maintainable: async () => [A, B, ORDINARY],
    summaryWorkspaces: async () => [A, B],
    prune: async () => 0,
    enqueue: async (workspace) => {
      calls.push(`enqueue ${workspace.versionId}`)
      rows.set(workspace.versionId, workspace)
      return true
    },
    claim: async (limit) => [...rows.values()].slice(0, limit).map((workspace): DueWorkClaim => ({
      job: STATIC_COLD_BUILD_JOB, ...workspace, slot: new Date(0), attempts: options.attempts ?? 1,
    })),
    complete: async (claim) => { calls.push(`complete ${claim.versionId}`) },
    release: async (claim, error, retryAfterMs) => {
      calls.push(`release ${claim.versionId} ${retryAfterMs ?? 'now'} ${error}`)
    },
    releaseUncounted: async (claim, reason) => {
      calls.push(`uncounted ${claim.versionId} ${reason}`)
    },
  }
  return { seam, calls }
}

const equal: StaticColdBuildPassOutcome = { ran: true, outcome: 'equal', summary: 'equal' }

describe('static cold build queue', () => {
  it('is registered as a workspace-keyable maintenance job', () => {
    expect(MAINTENANCE_JOBS[STATIC_COLD_BUILD_JOB]).toBeTypeOf('number')
    expect(WORKSPACE_KEYABLE_JOBS[STATIC_COLD_BUILD_JOB]).toBe(true)
  })

  it('is off unless STATIC_COLD_BUILD_QUEUE=on', () => {
    expect(staticColdBuildQueueEnabled({})).toBe(false)
    expect(staticColdBuildQueueEnabled({ STATIC_COLD_BUILD_QUEUE: 'off' })).toBe(false)
    expect(staticColdBuildQueueEnabled({ STATIC_COLD_BUILD_QUEUE: ' ON ' })).toBe(true)
  })

  it('refuses the whole window when switched off, before enqueuing anything', async () => {
    const { seam, calls } = fakeSeam()
    const ran: string[] = []
    const queue = createStaticColdBuildQueue({
      queue: seam, killSwitch: () => false, run: async (workspace) => { ran.push(workspace.versionId); return equal },
    })
    expect(await queue.tick()).toMatchObject({ ran: false, refused: 'kill_switch' })
    expect(calls).toEqual([])
    expect(ran).toEqual([])
  })

  it('proposes only the summary workspaces, and completes a conclusive run', async () => {
    const { seam, calls } = fakeSeam()
    const ran: string[] = []
    const queue = createStaticColdBuildQueue({
      queue: seam, killSwitch: () => true, windowCap: 5, log: () => undefined,
      run: async (workspace) => { ran.push(workspace.versionId); return equal },
    })
    const tick = await queue.tick()
    expect(calls.filter((call) => call.startsWith('enqueue'))).toEqual(['enqueue a', 'enqueue b'])
    expect(ran).toEqual(['a', 'b'])
    expect(tick).toMatchObject({ ran: true, claimed: 2, built: 2, failed: 0 })
    expect(calls.filter((call) => !call.startsWith('enqueue'))).toEqual(['complete a', 'complete b'])
  })

  it('runs units ONE AT A TIME', async () => {
    const { seam } = fakeSeam()
    let inFlight = 0
    let maxInFlight = 0
    const queue = createStaticColdBuildQueue({
      queue: seam, killSwitch: () => true, windowCap: 5, log: () => undefined,
      run: async () => {
        inFlight += 1
        maxInFlight = Math.max(maxInFlight, inFlight)
        await new Promise((resolve) => setTimeout(resolve, 5))
        inFlight -= 1
        return equal
      },
    })
    await queue.tick()
    expect(maxInFlight).toBe(1)
  })

  it('holds an INCONCLUSIVE run back (released with the retry delay), not completed', async () => {
    const { seam, calls } = fakeSeam()
    const queue = createStaticColdBuildQueue({
      queue: seam, killSwitch: () => true, retryAfterMs: 1234, log: () => undefined,
      run: async () => ({ ran: true, outcome: 'inconclusive', summary: 'moved' }),
    })
    const tick = await queue.tick()
    expect(tick.inconclusive).toBe(1)
    expect(calls).toContain('release a 1234 inconclusive: moved')
    expect(calls).not.toContain('complete a')
  })

  it('hands a FAILED run back with the retry delay and its error, and the window goes on', async () => {
    const { seam, calls } = fakeSeam()
    const queue = createStaticColdBuildQueue({
      queue: seam, killSwitch: () => true, windowCap: 5, retryAfterMs: 99, log: () => undefined, warn: () => undefined,
      run: async (workspace) => {
        if (workspace.versionId === 'a') throw new Error('storage unreachable')
        return equal
      },
    })
    const tick = await queue.tick()
    expect(tick).toMatchObject({ failed: 1, built: 1 })
    expect(calls).toContain('release a 99 storage unreachable')
    expect(calls).toContain('complete b')
  })

  it('releases (does not complete) a run that did not run, and a workspace this cell does not own', async () => {
    const { seam, calls } = fakeSeam()
    const queue = createStaticColdBuildQueue({
      queue: seam, killSwitch: () => true, windowCap: 5, log: () => undefined,
      owns: (workspace) => workspace.versionId !== 'b',
      run: async () => ({ ran: false, reason: 'skipped_locked' }),
    })
    const tick = await queue.tick()
    expect(tick.skipped).toBe(2)
    expect(calls).toContain('uncounted a not run: skipped_locked')
    expect(calls).toContain('uncounted b not owned by this cell')
    expect(calls.some((call) => call.startsWith('complete'))).toBe(false)
  })

  it('gives a row up for the slot past the attempt cap (completed, not run)', async () => {
    const { seam, calls } = fakeSeam({ attempts: 4 })
    const ran: string[] = []
    const queue = createStaticColdBuildQueue({
      queue: seam, killSwitch: () => true, maxAttempts: 3, warn: () => undefined,
      run: async (workspace) => { ran.push(workspace.versionId); return equal },
    })
    const tick = await queue.tick()
    expect(ran).toEqual([])
    expect(tick.units[0]).toMatchObject({ status: 'skipped', reason: 'too_many_attempts' })
    expect(calls).toContain('complete a')
  })

  it('a cell that does not own the workspace never closes its slot, whatever the attempt count', async () => {
    const { seam, calls } = fakeSeam({ attempts: 9 })
    const queue = createStaticColdBuildQueue({
      queue: seam, killSwitch: () => true, maxAttempts: 3, owns: () => false, run: async () => equal,
    })
    await queue.tick()
    expect(calls.filter((call) => !call.startsWith('enqueue'))).toEqual(['uncounted a not owned by this cell'])
  })

  it('stops the units not yet started when switched off mid-window', async () => {
    const { seam, calls } = fakeSeam()
    let on = true
    const queue = createStaticColdBuildQueue({
      queue: seam, killSwitch: () => on, windowCap: 5, log: () => undefined,
      run: async () => { on = false; return equal },
    })
    const tick = await queue.tick()
    expect(tick.built).toBe(1)
    expect(tick.units[1]).toMatchObject({ status: 'skipped', reason: 'kill_switch' })
    expect(calls).toContain('release b now static cold build queue switched off mid-window')
  })

  it('refuses a second concurrent tick rather than joining it', async () => {
    const { seam } = fakeSeam()
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const queue = createStaticColdBuildQueue({
      queue: seam, killSwitch: () => true, log: () => undefined,
      run: async () => { await gate; return equal },
    })
    const first = queue.tick()
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(await queue.tick()).toMatchObject({ ran: false, refused: 'tick_in_flight' })
    release()
    expect((await first).ran).toBe(true)
  })
})
