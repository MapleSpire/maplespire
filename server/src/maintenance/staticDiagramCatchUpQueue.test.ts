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
 * the promoted-workspace DiagramDoc catch-up queue's policy, against
 * a fake seam. The real statements and the real run are driven through this
 * queue and the coordinator by
 * `readModel/staticDiagramCatchUp.integration.test.ts`.
 */

import { describe, expect, it } from 'vitest'
import type { DueWorkClaim } from './dueWork.js'
import {
  createStaticDiagramCatchUpQueue,
  DEFAULT_YIELD_RETRY_MS,
  STATIC_DIAGRAM_CATCHUP_JOB,
  staticDiagramCatchUpEnabled,
  type StaticDiagramCatchUpPassOutcome,
  type StaticDiagramCatchUpQueueSeam,
  type StaticDiagramCatchUpWorkspace,
} from './staticDiagramCatchUpQueue.js'
import { MAINTENANCE_JOBS, WORKSPACE_KEYABLE_JOBS } from './coordinator.js'

const A = { landscapeId: 'l', versionId: 'a' }
const B = { landscapeId: 'l', versionId: 'b' }
const DONE = { landscapeId: 'l', versionId: 'done' }

function fakeSeam(options: { attempts?: number } = {}) {
  const calls: string[] = []
  const rows = new Map<string, StaticDiagramCatchUpWorkspace>()
  const seam: StaticDiagramCatchUpQueueSeam = {
    maintainable: async () => [A, B, DONE],
    owedWorkspaces: async () => [A, B],
    prune: async () => 0,
    enqueue: async (workspace) => {
      calls.push(`enqueue ${workspace.versionId}`)
      rows.set(workspace.versionId, workspace)
      return true
    },
    claim: async (limit) => [...rows.values()].slice(0, limit).map((workspace): DueWorkClaim => ({
      job: STATIC_DIAGRAM_CATCHUP_JOB, ...workspace, slot: new Date(0), attempts: options.attempts ?? 1,
    })),
    complete: async (claim) => { calls.push(`complete ${claim.versionId}`) },
    release: async (claim, error, retryAfterMs) => {
      calls.push(`release ${claim.versionId} ${retryAfterMs ?? 'now'} ${error}`)
    },
    releaseUncounted: async (claim, reason, retryAfterMs) => {
      calls.push(`uncounted ${claim.versionId} ${retryAfterMs ?? 'now'} ${reason}`)
    },
  }
  return { seam, calls }
}

const ran = (outcome: 'completed' | 'already-complete' | 'yielded' | 'not-applicable'): StaticDiagramCatchUpPassOutcome =>
  ({ ran: true, outcome, summary: outcome })

describe('the static diagram catch-up — the promoted-workspace DiagramDoc catch-up queue', () => {
  it('is registered as a workspace-keyable maintenance job', () => {
    expect(MAINTENANCE_JOBS[STATIC_DIAGRAM_CATCHUP_JOB]).toBe(7)
    expect(WORKSPACE_KEYABLE_JOBS[STATIC_DIAGRAM_CATCHUP_JOB]).toBe(true)
  })

  it('is ON unless STATIC_DIAGRAM_CATCHUP=off (the repair of a data-loss shape)', () => {
    expect(staticDiagramCatchUpEnabled({})).toBe(true)
    expect(staticDiagramCatchUpEnabled({ STATIC_DIAGRAM_CATCHUP: '' })).toBe(true)
    expect(staticDiagramCatchUpEnabled({ STATIC_DIAGRAM_CATCHUP: 'on' })).toBe(true)
    expect(staticDiagramCatchUpEnabled({ STATIC_DIAGRAM_CATCHUP: ' Off ' })).toBe(false)
  })

  it('refuses the whole window when switched off, before enqueuing anything', async () => {
    const { seam, calls } = fakeSeam()
    let runs = 0
    const queue = createStaticDiagramCatchUpQueue({ queue: seam, killSwitch: () => false, run: async () => { runs += 1; return ran('completed') } })
    const tick = await queue.tick()
    expect([tick.ran, tick.refused, runs, calls]).toEqual([false, 'kill_switch', 0, []])
  })

  it('proposes only the OWED workspaces, and completes a completed run', async () => {
    const { seam, calls } = fakeSeam()
    const seen: string[] = []
    const queue = createStaticDiagramCatchUpQueue({
      queue: seam, killSwitch: () => true, windowCap: 5, log: () => undefined,
      run: async (workspace) => { seen.push(workspace.versionId); return ran('completed') },
    })
    const tick = await queue.tick()
    expect(calls.filter((call) => call.startsWith('enqueue'))).toEqual(['enqueue a', 'enqueue b'])
    expect(seen).toEqual(['a', 'b'])
    expect(calls.filter((call) => call.startsWith('complete'))).toEqual(['complete a', 'complete b'])
    expect([tick.enqueued, tick.claimed, tick.completed, tick.failed]).toEqual([2, 2, 2, 0])
  })

  it('a YIELDED run keeps its row due, uncounted, held back by the yield delay', async () => {
    const { seam, calls } = fakeSeam()
    const queue = createStaticDiagramCatchUpQueue({ queue: seam, killSwitch: () => true, windowCap: 1, log: () => undefined, run: async () => ran('yielded') })
    const tick = await queue.tick()
    expect(calls.filter((call) => !call.startsWith('enqueue'))).toEqual([`uncounted a ${DEFAULT_YIELD_RETRY_MS} yielded: yielded`])
    expect(tick.yielded).toBe(1)
  })

  it('by default, a workspace that keeps yielding does not hold its cell\'s only window', async () => {
    const { seam, calls } = fakeSeam()
    const queue = createStaticDiagramCatchUpQueue({
      queue: seam, killSwitch: () => true, log: () => undefined,
      run: async (workspace) => ran(workspace.versionId === 'a' ? 'yielded' : 'completed'),
    })
    const tick = await queue.tick()
    expect(calls.filter((call) => !call.startsWith('enqueue'))).toEqual([`uncounted a ${DEFAULT_YIELD_RETRY_MS} yielded: yielded`, 'complete b'])
    expect([tick.yielded, tick.completed]).toEqual([1, 1])
  })

  it('a run that did not start (another replica, no projector) is handed back uncounted', async () => {
    const { seam, calls } = fakeSeam()
    const queue = createStaticDiagramCatchUpQueue({
      queue: seam, killSwitch: () => true, windowCap: 1, run: async () => ({ ran: false, reason: 'skipped_locked' }),
    })
    await queue.tick()
    expect(calls.filter((call) => !call.startsWith('enqueue'))).toEqual([`uncounted a ${DEFAULT_YIELD_RETRY_MS} not run: skipped_locked`])
  })

  it('hands a FAILED run back COUNTED, with the retry delay and its error, and the window goes on', async () => {
    const { seam, calls } = fakeSeam()
    const queue = createStaticDiagramCatchUpQueue({
      queue: seam, killSwitch: () => true, windowCap: 2, retryAfterMs: 123, warn: () => undefined, log: () => undefined,
      run: async (workspace) => {
        if (workspace.versionId === 'a') throw new Error('boom')
        return ran('completed')
      },
    })
    const tick = await queue.tick()
    expect(calls.filter((call) => !call.startsWith('enqueue'))).toEqual(['release a 123 boom', 'complete b'])
    expect([tick.failed, tick.completed]).toEqual([1, 1])
  })

  it('a workspace this cell does not own is handed back uncounted and never run', async () => {
    const { seam, calls } = fakeSeam({ attempts: 99 })
    let runs = 0
    const queue = createStaticDiagramCatchUpQueue({
      queue: seam, killSwitch: () => true, owns: () => false, run: async () => { runs += 1; return ran('completed') },
    })
    await queue.tick()
    expect(runs).toBe(0)
    expect(calls.filter((call) => !call.startsWith('enqueue'))).toEqual([
      `uncounted a ${DEFAULT_YIELD_RETRY_MS} not owned by this cell`, `uncounted b ${DEFAULT_YIELD_RETRY_MS} not owned by this cell`,
    ])
  })

  it('hands back the rows this cell does not own BEFORE running its own', async () => {
    const { seam, calls } = fakeSeam()
    const queue = createStaticDiagramCatchUpQueue({
      queue: seam, killSwitch: () => true, log: () => undefined,
      owns: (workspace) => workspace.versionId === 'a',
      run: async (workspace) => { calls.push(`run ${workspace.versionId}`); return ran('completed') },
    })
    await queue.tick()
    expect(calls.filter((call) => !call.startsWith('enqueue'))).toEqual([
      `uncounted b ${DEFAULT_YIELD_RETRY_MS} not owned by this cell`, 'run a', 'complete a',
    ])
  })

  it('gives a row up for the slot past the attempt cap (completed, not run)', async () => {
    const { seam, calls } = fakeSeam({ attempts: 6 })
    let runs = 0
    const queue = createStaticDiagramCatchUpQueue({
      queue: seam, killSwitch: () => true, windowCap: 1, warn: () => undefined, run: async () => { runs += 1; return ran('completed') },
    })
    await queue.tick()
    expect(runs).toBe(0)
    expect(calls.filter((call) => !call.startsWith('enqueue'))).toEqual(['complete a'])
  })

  it('refuses a second concurrent tick rather than joining it', async () => {
    const { seam } = fakeSeam()
    let release: () => void = () => undefined
    const queue = createStaticDiagramCatchUpQueue({
      queue: seam, killSwitch: () => true, windowCap: 1, log: () => undefined,
      run: () => new Promise((resolve) => { release = () => resolve(ran('completed')) }),
    })
    const first = queue.tick()
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect((await queue.tick()).refused).toBe('tick_in_flight')
    release()
    expect((await first).ran).toBe(true)
  })
})
