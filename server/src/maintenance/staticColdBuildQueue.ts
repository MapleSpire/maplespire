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
 * the static cold build — THE STATIC COLD BUILD QUEUE: `readModel/staticColdBuild.ts` run
 * over every summary workspace as a QUEUED maintenance job on the due-work
 * queue, never on a takeover or recovery path.
 *
 * the two mechanisms kept apart: the queue's exclusion is the due-work
 * ROW (`claimDueWork`, `FOR UPDATE SKIP LOCKED`, a lease), so two cells never
 * run one workspace's unit; the advisory lock (the coordinator's) covers
 * the run — taken by the `run` the wiring passes (`coordinator.run`, keyed by
 * the workspace when `MAINTENANCE_WORKSPACE_KEYED=on`, by the job name
 * otherwise). This module adds no third mechanism.
 *
 * what the run MUTATES is the shadow (temporary tables of one
 * session), one seal written under the projection mutex, and one report row;
 * it never writes a live `ro_*` row. Its duration and memory are measured at
 * 12 000 and 100 000 objects;
 * the projection mutex is held only for the seal (the `sealMs` phase).
 *
 * OFF BY DEFAULT (`STATIC_COLD_BUILD_QUEUE=on` to run), read on every claim
 * and before every unit, so turning it off mid-window stops the units that
 * have not started. No size ceiling is invented here: the measurements are
 * recorded, and a ceiling waits for an owner's number.
 */

export const STATIC_COLD_BUILD_JOB = 'static_cold_build' as const

/** Read at CLAIM time and before every unit, never at boot. */
export const STATIC_COLD_BUILD_QUEUE_ENV = 'STATIC_COLD_BUILD_QUEUE'

/** One unit per window: a run materialises every document of a workspace,
 * one batch at a time — two at once would double the peak. */
export const DEFAULT_WINDOW_CAP = 1

/** How long a claimed row is respected. The measured run at 100 000 objects
 * is in the measure record; the lease is set well above it so a live run is
 * never re-claimed under itself. */
export const DEFAULT_CLAIM_LEASE_MS = 60 * 60 * 1_000

/** Claims per row per slot before the queue completes it and waits for the
 * next slot — a workspace whose read model never holds still (inconclusive)
 * or whose run keeps failing must not hold every window. */
export const DEFAULT_MAX_ATTEMPTS = 3

/** How long an inconclusive or failed unit is held back before it may be
 * claimed again inside the same slot. */
export const DEFAULT_RETRY_AFTER_MS = 30 * 60 * 1_000

export interface StaticColdBuildWorkspace {
  landscapeId: string
  versionId: string
}

/** What one run did. `ran: false` is not a failure: the coordinator gave the
 * job to another replica, or the process is stopping. */
export type StaticColdBuildPassOutcome =
  | { ran: true; outcome: 'equal' | 'differs' | 'inconclusive' | 'not-applicable'; summary: string }
  | { ran: false; reason: string }

export interface StaticColdBuildQueueSeam {
  maintainable(): Promise<StaticColdBuildWorkspace[]>
  /** The summary workspaces with a baseline of their own (a sparse draft
   * reads its base version's rows and has nothing to rebuild). */
  summaryWorkspaces(): Promise<StaticColdBuildWorkspace[]>
  prune(beforeSlot: Date): Promise<number>
  enqueue(workspace: StaticColdBuildWorkspace, slot: Date): Promise<boolean>
  claim(limit: number): Promise<DueWorkClaim[]>
  complete(claim: DueWorkClaim): Promise<void>
  release(claim: DueWorkClaim, error: string, retryAfterMs?: number): Promise<void>
  /** Hand back a claim that did NOT run — not owned here, or the coordinator
   * gave the job to another replica — WITHOUT counting it as an attempt
   * (`claimDueWork` counts every claim). Round-2 review: otherwise N cells
   * that do not own a workspace use its attempts up, and the owner's claim
   * closes the slot unrun, every slot. */
  releaseUncounted(claim: DueWorkClaim, reason: string): Promise<void>
}

export interface StaticColdBuildQueueDeps {
  readonly queue: StaticColdBuildQueueSeam
  readonly killSwitch: () => boolean
  /** Does this cell hold the workspace's lease? Asked before the run, which
   * reads every document of the workspace. Default: owns everything. */
  readonly owns?: (workspace: StaticColdBuildWorkspace) => boolean
  readonly run: (workspace: StaticColdBuildWorkspace) => Promise<StaticColdBuildPassOutcome>
  readonly windowCap?: number
  readonly maxAttempts?: number
  readonly retryAfterMs?: number
  /** Dedup window AND cadence: one row per workspace per interval. */
  readonly intervalMs?: number
  readonly now?: () => Date
  readonly log?: (message: string) => void
  readonly warn?: (message: string) => void
}

export interface StaticColdBuildQueueUnit extends StaticColdBuildWorkspace {
  status: 'built' | 'skipped' | 'failed'
  outcome?: 'equal' | 'differs' | 'inconclusive' | 'not-applicable'
  reason?: string
}

export interface StaticColdBuildQueueTick {
  ran: boolean
  refused?: 'tick_in_flight' | 'kill_switch'
  enqueued: number
  claimed: number
  built: number
  differs: number
  inconclusive: number
  skipped: number
  failed: number
  units: StaticColdBuildQueueUnit[]
}

export interface StaticColdBuildQueue {
  tick(): Promise<StaticColdBuildQueueTick>
}

const keyOf = (workspace: StaticColdBuildWorkspace) => `${workspace.landscapeId}\u0000${workspace.versionId}`

export function createStaticColdBuildQueue(deps: StaticColdBuildQueueDeps): StaticColdBuildQueue {
  const log = deps.log ?? ((message: string) => console.log(message))
  const warn = deps.warn ?? ((message: string) => console.warn(message))
  const now = deps.now ?? (() => new Date())
  const intervalMs = deps.intervalMs ?? 24 * 60 * 60 * 1_000
  const windowCap = deps.windowCap ?? DEFAULT_WINDOW_CAP
  const maxAttempts = deps.maxAttempts ?? DEFAULT_MAX_ATTEMPTS
  const retryAfterMs = deps.retryAfterMs ?? DEFAULT_RETRY_AFTER_MS
  const owns = deps.owns ?? (() => true)
  // A second concurrent tick is REFUSED, not joined (compactionQueue.ts).
  let tickInFlight = false
  const label = (workspace: StaticColdBuildWorkspace) => `${workspace.landscapeId}/${workspace.versionId}`

  async function enqueue(): Promise<number> {
    const slot = quantizeSlot(now(), intervalMs)
    await deps.queue.prune(slot)
    // The single enumeration of workspaces (`maintainableWorkspaces.ts`),
    // narrowed to the summary ones — never a second read of `versions`.
    const summary = new Set((await deps.queue.summaryWorkspaces()).map(keyOf))
    let enqueued = 0
    for (const workspace of await deps.queue.maintainable()) {
      if (!summary.has(keyOf(workspace))) continue
      if (await deps.queue.enqueue(workspace, slot)) enqueued += 1
    }
    return enqueued
  }

  async function runUnit(claim: DueWorkClaim): Promise<StaticColdBuildQueueUnit> {
    const workspace = { landscapeId: claim.landscapeId, versionId: claim.versionId }
    // CLAUDE.md rule 3, walked: every await between the claim and the hand
    // back can throw; `settled` tracks "the row was handed back", and the
    // `finally` hands it back otherwise, so no throw leaves it claimed for
    // the whole lease with no `last_error`.
    let settled = false
    const complete = async () => { await deps.queue.complete(claim); settled = true }
    const release = async (reason: string, delayMs?: number) => {
      await deps.queue.release(claim, reason, delayMs)
      settled = true
    }
    const releaseUncounted = async (reason: string) => {
      await deps.queue.releaseUncounted(claim, reason)
      settled = true
    }
    try {
      if (!deps.killSwitch()) {
        await release('static cold build queue switched off mid-window')
        return { ...workspace, status: 'skipped', reason: 'kill_switch' }
      }
      // OWNERSHIP BEFORE THE CAP, and handed back UNCOUNTED (reviews F3 and
      // round 2): a claim this cell may not run is not an attempt.
      if (!owns(workspace)) {
        await releaseUncounted('not owned by this cell')
        return { ...workspace, status: 'skipped', reason: 'not_owned' }
      }
      if (claim.attempts > maxAttempts) {
        await complete()
        warn(`[static-cold-build-queue] ${label(workspace)}: gave up for this slot after ${claim.attempts - 1} attempts`)
        return { ...workspace, status: 'skipped', reason: 'too_many_attempts' }
      }
      const pass = await deps.run(workspace)
      if (!pass.ran) {
        // The work is still due: another replica holds the job, or this
        // process is stopping.
        await releaseUncounted(`not run: ${pass.reason}`)
        return { ...workspace, status: 'skipped', reason: pass.reason }
      }
      if (pass.outcome === 'inconclusive') {
        // The read model moved under the run: held back, then tried again
        // inside the slot (bounded by `maxAttempts`).
        await release(`inconclusive: ${pass.summary}`, retryAfterMs)
      } else {
        await complete()
      }
      log(`[static-cold-build-queue] ${pass.summary}`)
      return { ...workspace, status: 'built', outcome: pass.outcome }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      warn(`[static-cold-build-queue] ${label(workspace)}: failed: ${message}`)
      if (!settled) {
        await release(message, retryAfterMs).catch((releaseError: unknown) => {
          warn(`[static-cold-build-queue] ${label(workspace)}: the release failed too (the lease returns the row): ${String(releaseError)}`)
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
    async tick(): Promise<StaticColdBuildQueueTick> {
      const empty = { enqueued: 0, claimed: 0, built: 0, differs: 0, inconclusive: 0, skipped: 0, failed: 0, units: [] }
      if (tickInFlight) return { ran: false, refused: 'tick_in_flight', ...empty }
      if (!deps.killSwitch()) return { ran: false, refused: 'kill_switch', ...empty }
      tickInFlight = true
      try {
        const enqueued = await enqueue()
        const claims = await deps.queue.claim(windowCap)
        const units: StaticColdBuildQueueUnit[] = []
        // ONE AT A TIME: a run's peak is one batch of documents; two runs
        // would hold two.
        for (const claim of claims) units.push(await runUnit(claim))
        return {
          ran: true,
          enqueued,
          claimed: claims.length,
          built: units.filter((unit) => unit.status === 'built').length,
          differs: units.filter((unit) => unit.outcome === 'differs').length,
          inconclusive: units.filter((unit) => unit.outcome === 'inconclusive').length,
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
export function staticColdBuildDueWorkSeam(db: QueueDb, cellId: string, leaseMs = DEFAULT_CLAIM_LEASE_MS): StaticColdBuildQueueSeam {
  return {
    maintainable: () => enumerateMaintainableWorkspaces(db),
    summaryWorkspaces: async () => (await db.query<{ landscape_id: string; version_id: string }>(
      // a summary copy is witnessed once published, never while its
      // job builds its rows.
      `SELECT workspace.landscape_id, workspace.version_id FROM read_model_static_workspaces workspace
        WHERE workspace.base_version_id IS NULL
          AND NOT EXISTS (
            SELECT 1 FROM read_model_version_copies copy
             WHERE copy.landscape_id = workspace.landscape_id AND copy.version_id = workspace.version_id
               AND copy.state <> 'published')`,
    )).rows.map((row) => ({ landscapeId: row.landscape_id, versionId: row.version_id })),
    prune: (beforeSlot) => pruneCompletedDueWork(db, STATIC_COLD_BUILD_JOB, beforeSlot),
    enqueue: (workspace, slot) => enqueueDueWork(
      db, { job: STATIC_COLD_BUILD_JOB, landscapeId: workspace.landscapeId, versionId: workspace.versionId }, slot),
    claim: (limit) => claimDueWork(db, STATIC_COLD_BUILD_JOB, cellId, leaseMs, limit),
    complete: (claim) => completeDueWork(db, claim),
    release: (claim, error, retryAfterMs) => releaseDueWork(db, claim, error, retryAfterMs),
    releaseUncounted: async (claim, reason) => {
      await releaseDueWork(db, claim, reason)
      await db.query(
        `UPDATE maintenance_due_work SET attempts = GREATEST(attempts - 1, 0)
          WHERE job_name = $1 AND landscape_id = $2 AND version_id = $3 AND slot = $4`,
        [claim.job, claim.landscapeId, claim.versionId, claim.slot],
      )
    },
  }
}

/** OFF unless the environment says otherwise, read on every call. */
export function staticColdBuildQueueEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env[STATIC_COLD_BUILD_QUEUE_ENV] ?? '').trim().toLowerCase() === 'on'
}
