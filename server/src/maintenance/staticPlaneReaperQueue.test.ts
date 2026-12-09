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

import { describe, expect, it, vi } from 'vitest'
import type { DueWorkClaim } from './dueWork.js'
import {
  createStaticPlaneReaperQueue,
  staticPlaneReaperMode,
  type StaticPlaneReaperMode,
  type StaticPlaneReaperQueueSeam,
} from './staticPlaneReaperQueue.js'

const A = { landscapeId: 'l', versionId: 'a' }
const B = { landscapeId: 'l', versionId: 'b' }
const claimOf = (w: typeof A, attempts = 1): DueWorkClaim => ({
  job: 'static_plane_reaper', landscapeId: w.landscapeId, versionId: w.versionId, slot: new Date(0), attempts,
})

function seam(claims: DueWorkClaim[]): StaticPlaneReaperQueueSeam & { calls: string[] } {
  const calls: string[] = []
  return {
    calls,
    maintainable: async () => [A, B, { landscapeId: 'l', versionId: 'ordinary' }],
    summaryWorkspaces: async () => [A, B],
    prune: async () => 0,
    enqueue: async (w) => { calls.push(`enqueue ${w.versionId}`); return true },
    claim: async () => claims,
    complete: async (c) => { calls.push(`complete ${c.versionId}`) },
    release: async (c, error) => { calls.push(`release ${c.versionId}: ${error}`) },
  }
}

describe('the static plane reaper queue', () => {
  it('reads its mode from the environment: report unless off or apply, never apply by accident', () => {
    expect(staticPlaneReaperMode({})).toBe('report')
    expect(staticPlaneReaperMode({ STATIC_PLANE_REAPER: ' APPLY ' })).toBe('apply')
    expect(staticPlaneReaperMode({ STATIC_PLANE_REAPER: 'off' })).toBe('off')
    expect(staticPlaneReaperMode({ STATIC_PLANE_REAPER: 'yes' })).toBe('report')
    expect(staticPlaneReaperMode({ STATIC_PLANE_REAPER: '' })).toBe('report')
  })

  it('enqueues the summary workspaces only, runs in the mode it is given, and hands every claim back', async () => {
    const queue = seam([claimOf(A), claimOf(B)])
    let mode: StaticPlaneReaperMode = 'report'
    const run = vi.fn(async (w: typeof A, apply: boolean) => ({
      ran: true as const, outcome: apply ? 'applied' : 'reported', summary: `${w.versionId} ${apply}`, retry: w.versionId === 'b',
    }))
    const tick = await createStaticPlaneReaperQueue({ queue, mode: () => mode, run, log: () => undefined }).tick()
    expect(tick).toMatchObject({ ran: true, enqueued: 2, claimed: 2, completed: 1, skipped: 1, failed: 0 })
    expect(queue.calls).toEqual(['enqueue a', 'enqueue b', 'complete a', 'release b: b false'])
    expect(run.mock.calls.map(([, apply]) => apply)).toEqual([false, false])
    mode = 'apply'
    await createStaticPlaneReaperQueue({ queue: seam([claimOf(A)]), mode: () => mode, run, log: () => undefined }).tick()
    expect(run.mock.calls.at(-1)?.[1], 'apply only when the mode says so').toBe(true)
  })

  it('off: no tick, and a unit switched off mid-window is handed back without running', async () => {
    const run = vi.fn()
    expect(await createStaticPlaneReaperQueue({ queue: seam([claimOf(A)]), mode: () => 'off', run }).tick())
      .toMatchObject({ ran: false, refused: 'off' })
    let reads = 0
    const queue = seam([claimOf(A)])
    const tick = await createStaticPlaneReaperQueue({
      queue, mode: () => (reads++ === 0 ? 'report' : 'off'), run, log: () => undefined,
    }).tick()
    expect(run).not.toHaveBeenCalled()
    expect(tick.skipped).toBe(1)
    expect(queue.calls.at(-1)).toContain('release a')
  })

  it('a run that throws is released with its error; a row past its attempts is completed for the slot', async () => {
    const queue = seam([claimOf(A), claimOf(B, 9)])
    const tick = await createStaticPlaneReaperQueue({
      queue, mode: () => 'apply', run: async () => { throw new Error('boom') }, log: () => undefined, warn: () => undefined,
    }).tick()
    expect(tick).toMatchObject({ failed: 1, skipped: 1 })
    expect(queue.calls).toContain('release a: boom')
    expect(queue.calls).toContain('complete b')
  })

  it('a workspace this cell does not own is handed back, not run', async () => {
    const run = vi.fn()
    const queue = seam([claimOf(A)])
    await createStaticPlaneReaperQueue({ queue, mode: () => 'apply', run, owns: () => false }).tick()
    expect(run).not.toHaveBeenCalled()
    expect(queue.calls.at(-1)).toBe('release a: not owned by this cell')
  })
})
