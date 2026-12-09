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

import {
  claimDueWork,
  completeDueWork,
  enqueueDueWork,
  pruneCompletedDueWork,
  quantizeSlot,
  releaseDueWork,
  type DueWorkClaim,
} from './dueWork.js'
import { enumerateMaintainableWorkspaces } from './maintainableWorkspaces.js'

/**
 * the static diagram catch-up — THE PROMOTED-WORKSPACE DIAGRAMDOC CATCH-UP QUEUE:
 * `readModel/staticDiagramCatchUp.ts` run once per promotion, for every
 * promoted summary workspace whose catch-up is not recorded complete, as a
 * QUEUED maintenance job — never on a takeover or recovery path.
 *
 * the two mechanisms kept apart, as `staticColdBuildQueue.ts` keeps them:
 * the due-work ROW excludes a second cell (`claimDueWork`, `FOR UPDATE SKIP
 * LOCKED`, a lease); the coordinator's advisory lock covers the run (the
 * `run` the wiring passes). Under both, every page's WRITE goes through the
 * workspace's static projector tail and the projection mutex.
 *
 * the critical section's duration: one page
 * (`STATIC_DIAGRAM_CATCHUP_PAGE` diagrams) under the projection mutex, measured
 * in an internal measurement record.
 *
 * ON BY DEFAULT, unlike the cold build (a witness): this is the repair of a
 * data-loss shape, and leaving it off leaves every promoted workspace serving
 * registry stubs. `STATIC_DIAGRAM_CATCHUP=off` stops it, read at claim time
 * and before every unit.
 */

export const STATIC_DIAGRAM_CATCHUP_JOB = 'static_diagram_catchup' as const

/** Read at CLAIM time and before every unit, never at boot. */
export const STATIC_DIAGRAM_CATCHUP_ENV = 'STATIC_DIAGRAM_CATCHUP'

/** Units claimed per window, run ONE AT A TIME (a run's peak is one page).
 * More than one so a workspace that keeps yielding (its projector not
 * attached here) cannot hold the only window of its cell (locks review N2;
 * a yield now costs no storage read: `ready`). */
export const DEFAULT_WINDOW_CAP = 4

/** How long a claimed row is respected: well above a run (measured). */
export const DEFAULT_CLAIM_LEASE_MS = 60 * 60 * 1_000

/** Counted claims per row per slot before the slot gives up on it. */
export const DEFAULT_MAX_ATTEMPTS = 5

/** How long a FAILED unit is held back before it may be claimed again. */
export const DEFAULT_RETRY_AFTER_MS = 5 * 60 * 1_000

/** How long a YIELDED unit (the projector not attached yet, the mutex busy)
 * waits: not a failure, so it is not counted — but not re-claimed at once.
 * Short, because the common yield is the one right after a promotion, before
 * the static projector's next descriptor reload attaches the workspace; the next claim
 * still waits for the next tick. */
export const DEFAULT_YIELD_RETRY_MS = 10 * 1_000

export interface StaticDiagramCatchUpWorkspace {
  landscapeId: string
  versionId: string
}

export type StaticDiagramCatchUpPassOutcome =
  | { ran: true; outcome: 'completed' | 'already-complete' | 'yielded' | 'not-applicable'; summary: string }
  | { ran: false; reason: string }

export interface StaticDiagramCatchUpQueueSeam {
  maintainable(): Promise<StaticDiagramCatchUpWorkspace[]>
  /** Promoted summary workspaces whose catch-up is not recorded complete. */
  owedWorkspaces(): Promise<StaticDiagramCatchUpWorkspace[]>
  prune(beforeSlot: Date): Promise<number>
  enqueue(workspace: StaticDiagramCatchUpWorkspace, slot: Date): Promise<boolean>
  claim(limit: number): Promise<DueWorkClaim[]>
  complete(claim: DueWorkClaim): Promise<void>
  release(claim: DueWorkClaim, error: string, retryAfterMs?: number): Promise<void>
  /** Hand back a claim that did not run WITHOUT counting it as an attempt. */
  releaseUncounted(claim: DueWorkClaim, reason: string, retryAfterMs?: number): Promise<void>
}

export interface StaticDiagramCatchUpQueueDeps {
  readonly queue: StaticDiagramCatchUpQueueSeam
  readonly killSwitch: () => boolean
  readonly owns?: (workspace: StaticDiagramCatchUpWorkspace) => boolean
  readonly run: (workspace: StaticDiagramCatchUpWorkspace) => Promise<StaticDiagramCatchUpPassOutcome>
  readonly windowCap?: number
  readonly maxAttempts?: number
  readonly retryAfterMs?: number
  readonly yieldRetryMs?: number
  /** Dedup window: one row per workspace per interval. */
  readonly intervalMs?: number
  readonly now?: () => Date
  readonly log?: (message: string) => void
  readonly warn?: (message: string) => void
}

export interface StaticDiagramCatchUpQueueUnit extends StaticDiagramCatchUpWorkspace {
  status: 'ran' | 'skipped' | 'failed'
  outcome?: 'completed' | 'already-complete' | 'yielded' | 'not-applicable'
  reason?: string
}

export interface StaticDiagramCatchUpQueueTick {
  ran: boolean
  refused?: 'tick_in_flight' | 'kill_switch'
  enqueued: number
  claimed: number
  completed: number
  yielded: number
  skipped: number
  failed: number
  units: StaticDiagramCatchUpQueueUnit[]
}

export interface StaticDiagramCatchUpQueue {
  tick(): Promise<StaticDiagramCatchUpQueueTick>
}

const keyOf = (workspace: StaticDiagramCatchUpWorkspace) => `${workspace.landscapeId}\u0000${workspace.versionId}`

export function createStaticDiagramCatchUpQueue(deps: StaticDiagramCatchUpQueueDeps): StaticDiagramCatchUpQueue {
  const log = deps.log ?? ((message: string) => console.log(message))
  const warn = deps.warn ?? ((message: string) => console.warn(message))
  const now = deps.now ?? (() => new Date())
  const intervalMs = deps.intervalMs ?? 60 * 60 * 1_000
  const windowCap = deps.windowCap ?? DEFAULT_WINDOW_CAP
  const maxAttempts = deps.maxAttempts ?? DEFAULT_MAX_ATTEMPTS
  const retryAfterMs = deps.retryAfterMs ?? DEFAULT_RETRY_AFTER_MS
  const yieldRetryMs = deps.yieldRetryMs ?? DEFAULT_YIELD_RETRY_MS
  const owns = deps.owns ?? (() => true)
  let tickInFlight = false
  const label = (workspace: StaticDiagramCatchUpWorkspace) => `${workspace.landscapeId}/${workspace.versionId}`

  async function enqueue(): Promise<number> {
    const slot = quantizeSlot(now(), intervalMs)
    await deps.queue.prune(slot)
    const owed = new Set((await deps.queue.owedWorkspaces()).map(keyOf))
    if (!owed.size) return 0
    let enqueued = 0
    // The single enumeration of workspaces (`maintainableWorkspaces.ts`),
    // narrowed to the owed ones.
    for (const workspace of await deps.queue.maintainable()) {
      if (!owed.has(keyOf(workspace))) continue
      if (await deps.queue.enqueue(workspace, slot)) enqueued += 1
    }
    return enqueued
  }

  async function runUnit(claim: DueWorkClaim): Promise<StaticDiagramCatchUpQueueUnit> {
    const workspace = { landscapeId: claim.landscapeId, versionId: claim.versionId }
    // CLAUDE.md rule 3: every await between the claim and the hand-back can
    // throw; `settled` tracks "the row was handed back", the `finally` hands
    // it back otherwise.
    let settled = false
    const complete = async () => { await deps.queue.complete(claim); settled = true }
    const release = async (reason: string, delayMs?: number) => {
      await deps.queue.release(claim, reason, delayMs)
      settled = true
    }
    const releaseUncounted = async (reason: string, delayMs?: number) => {
      await deps.queue.releaseUncounted(claim, reason, delayMs)
      settled = true
    }
    try {
      if (!deps.killSwitch()) {
        await releaseUncounted('static diagram catch-up queue switched off mid-window')
        return { ...workspace, status: 'skipped', reason: 'kill_switch' }
      }
      if (!owns(workspace)) {
        // Held back like a yield: released at once it would be claimed again
        // by this cell on every window (correctness review N5).
        await releaseUncounted('not owned by this cell', yieldRetryMs)
        return { ...workspace, status: 'skipped', reason: 'not_owned' }
      }
      if (claim.attempts > maxAttempts) {
        await complete()
        warn(`[static-diagram-catchup-queue] ${label(workspace)}: gave up for this slot after ${claim.attempts - 1} attempts`)
        return { ...workspace, status: 'skipped', reason: 'too_many_attempts' }
      }
      const pass = await deps.run(workspace)
      if (!pass.ran) {
        await releaseUncounted(`not run: ${pass.reason}`, yieldRetryMs)
        return { ...workspace, status: 'skipped', reason: pass.reason }
      }
      if (pass.outcome === 'yielded') {
        // Progress is kept (the cursor moved with every committed page); the
        // rest is still owed. Not an attempt: the projector was not ready.
        await releaseUncounted(`yielded: ${pass.summary}`, yieldRetryMs)
      } else {
        await complete()
      }
      log(`[static-diagram-catchup-queue] ${pass.summary}`)
      return { ...workspace, status: 'ran', outcome: pass.outcome }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      warn(`[static-diagram-catchup-queue] ${label(workspace)}: failed: ${message}`)
      if (!settled) {
        await release(message, retryAfterMs).catch((releaseError: unknown) => {
          warn(`[static-diagram-catchup-queue] ${label(workspace)}: the release failed too (the lease returns the row): ${String(releaseError)}`)
        })
        settled = true
      }
      return { ...workspace, status: 'failed', reason: message }
    } finally {
      if (!settled) {
        await deps.queue.release(claim, 'unit ended without handing the row back').catch(() => undefined)
      }
    }
  }

  return {
    async tick(): Promise<StaticDiagramCatchUpQueueTick> {
      const empty = { enqueued: 0, claimed: 0, completed: 0, yielded: 0, skipped: 0, failed: 0, units: [] }
      if (tickInFlight) return { ran: false, refused: 'tick_in_flight', ...empty }
      if (!deps.killSwitch()) return { ran: false, refused: 'kill_switch', ...empty }
      tickInFlight = true
      try {
        const enqueued = await enqueue()
        const claims = await deps.queue.claim(windowCap)
        const units: StaticDiagramCatchUpQueueUnit[] = []
        // The rows this cell does not own are handed back FIRST (locks review
        // round 2): left claimed while the units before them run, their owner
        // could not take them for that long.
        const mine: DueWorkClaim[] = []
        for (const claim of claims) {
          if (owns({ landscapeId: claim.landscapeId, versionId: claim.versionId })) mine.push(claim)
          else units.push(await runUnit(claim))
        }
        // ONE AT A TIME: a run's peak is one page of documents.
        for (const claim of mine) units.push(await runUnit(claim))
        return {
          ran: true,
          enqueued,
          claimed: claims.length,
          completed: units.filter((unit) => unit.outcome === 'completed' || unit.outcome === 'already-complete').length,
          yielded: units.filter((unit) => unit.outcome === 'yielded').length,
          skipped: units.filter((unit) => unit.status === 'skipped').length,
          failed: units.filter((unit) => unit.status === 'failed').length,
          units,
        }
      } finally {
        tickInFlight = false
      }
    },
  }
}

interface QueueDb {
  query<R extends Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): Promise<{ rows: R[]; rowCount?: number | null }>
}

/** The production seam: the real `dueWork.ts` statements. */
export function staticDiagramCatchUpDueWorkSeam(db: QueueDb, cellId: string, leaseMs = DEFAULT_CLAIM_LEASE_MS): StaticDiagramCatchUpQueueSeam {
  return {
    maintainable: () => enumerateMaintainableWorkspaces(db),
    owedWorkspaces: async () => (await db.query<{ landscape_id: string; version_id: string }>(
      `SELECT workspace.landscape_id, workspace.version_id
         FROM read_model_static_workspaces workspace
        WHERE workspace.source = 'promoted'
          AND NOT EXISTS (
            SELECT 1 FROM read_model_static_diagram_catchups catchup
             WHERE catchup.landscape_id = workspace.landscape_id
               AND catchup.version_id = workspace.version_id
               AND catchup.completed_at IS NOT NULL)`,
    )).rows.map((row) => ({ landscapeId: row.landscape_id, versionId: row.version_id })),
    prune: (beforeSlot) => pruneCompletedDueWork(db, STATIC_DIAGRAM_CATCHUP_JOB, beforeSlot),
    enqueue: (workspace, slot) => enqueueDueWork(
      db, { job: STATIC_DIAGRAM_CATCHUP_JOB, landscapeId: workspace.landscapeId, versionId: workspace.versionId }, slot),
    claim: (limit) => claimDueWork(db, STATIC_DIAGRAM_CATCHUP_JOB, cellId, leaseMs, limit),
    complete: (claim) => completeDueWork(db, claim),
    release: (claim, error, retryAfterMs) => releaseDueWork(db, claim, error, retryAfterMs),
    // ONE statement, and only while this cell still holds the claim (locks
    // review N4): two statements could release, fail the decrement, and then
    // have the unit's catch overwrite a claim another cell took in between.
    releaseUncounted: async (claim, reason, retryAfterMs) => {
      if (retryAfterMs !== undefined && (!Number.isFinite(retryAfterMs) || retryAfterMs < 0)) {
        throw new Error(`retry delay must be a non-negative number of milliseconds, got ${retryAfterMs}`)
      }
      await db.query(
        `UPDATE maintenance_due_work
            SET claimed_by = NULL,
                claimed_until = CASE WHEN $6::bigint IS NULL THEN NULL
                                     ELSE NOW() + ($6::bigint * INTERVAL '1 millisecond') END,
                last_error = $5,
                attempts = GREATEST(attempts - 1, 0)
          WHERE job_name = $1 AND landscape_id = $2 AND version_id = $3 AND slot = $4
            AND claimed_by = $7`,
        [claim.job, claim.landscapeId, claim.versionId, claim.slot, reason.slice(0, 2_000),
          retryAfterMs === undefined ? null : Math.floor(retryAfterMs), cellId],
      )
    },
  }
}

/** ON unless the environment says `off`, read on every call. */
export function staticDiagramCatchUpEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env[STATIC_DIAGRAM_CATCHUP_ENV] ?? '').trim().toLowerCase() !== 'off'
}
