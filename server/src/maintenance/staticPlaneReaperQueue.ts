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
 * the static-plane reaper — THE STATIC PLANE REAPER QUEUE: `readModel/staticPlaneReaper.ts`
 * run over every summary workspace once per interval (a day by default) as a
 * QUEUED maintenance job, never on a takeover or recovery path.
 *
 * the two mechanisms kept apart, as `staticColdBuildQueue.ts` keeps them:
 * the due-work ROW excludes a second cell (`claimDueWork`, `FOR UPDATE SKIP
 * LOCKED`, a lease); the coordinator's advisory lock covers the run — the
 * `run` the wiring passes (`coordinator.run`, fenced). This module adds no
 * third mechanism.
 *
 * what an apply mutates is paged — one transaction per
 * `STATIC_PLANE_REAPER_PAGE` segments, each measured — and its two cold builds are
 * the static cold build witness, measured there.
 *
 * `STATIC_PLANE_REAPER` = `off` | `report` | `apply`, read at claim time and
 * before every unit. REPORT BY DEFAULT: each run records its plan, digest and
 * what it would remove in `read_model_static_reaper_runs`, and removes
 * nothing; `apply` is the explicit opt-in.
 */

export const STATIC_PLANE_REAPER_JOB = 'static_plane_reaper' as const

export const STATIC_PLANE_REAPER_ENV = 'STATIC_PLANE_REAPER'

export type StaticPlaneReaperMode = 'off' | 'report' | 'apply'

/** `report` unless the environment says `off` or `apply`; anything else is
 * `report` — an unreadable value never turns into an apply. */
export function staticPlaneReaperMode(env: NodeJS.ProcessEnv = process.env): StaticPlaneReaperMode {
  const value = (env[STATIC_PLANE_REAPER_ENV] ?? '').trim().toLowerCase()
  if (value === 'off') return 'off'
  if (value === 'apply') return 'apply'
  return 'report'
}

/** One unit per window: an apply runs the cold build twice. */
export const DEFAULT_WINDOW_CAP = 1
export const DEFAULT_CLAIM_LEASE_MS = 60 * 60 * 1_000
export const DEFAULT_MAX_ATTEMPTS = 3
export const DEFAULT_RETRY_AFTER_MS = 30 * 60 * 1_000

export interface StaticPlaneReaperWorkspace {
  landscapeId: string
  versionId: string
}

export type StaticPlaneReaperPassOutcome =
  | { ran: true; outcome: string; summary: string; retry: boolean }
  | { ran: false; reason: string }

export interface StaticPlaneReaperQueueSeam {
  maintainable(): Promise<StaticPlaneReaperWorkspace[]>
  /** The summary workspaces (`read_model_static_workspaces`). */
  summaryWorkspaces(): Promise<StaticPlaneReaperWorkspace[]>
  prune(beforeSlot: Date): Promise<number>
  enqueue(workspace: StaticPlaneReaperWorkspace, slot: Date): Promise<boolean>
  claim(limit: number): Promise<DueWorkClaim[]>
  complete(claim: DueWorkClaim): Promise<void>
  release(claim: DueWorkClaim, error: string, retryAfterMs?: number): Promise<void>
}

export interface StaticPlaneReaperQueueDeps {
  readonly queue: StaticPlaneReaperQueueSeam
  /** The log prefix; `staticBaselineCompactionQueue.ts` runs this loop too. */
  readonly name?: string
  readonly mode: () => StaticPlaneReaperMode
  readonly owns?: (workspace: StaticPlaneReaperWorkspace) => boolean
  readonly run: (workspace: StaticPlaneReaperWorkspace, apply: boolean) => Promise<StaticPlaneReaperPassOutcome>
  readonly windowCap?: number
  readonly maxAttempts?: number
  readonly retryAfterMs?: number
  readonly intervalMs?: number
  readonly now?: () => Date
  readonly log?: (message: string) => void
  readonly warn?: (message: string) => void
}

export interface StaticPlaneReaperQueueTick {
  ran: boolean
  refused?: 'tick_in_flight' | 'off'
  enqueued: number
  claimed: number
  completed: number
  skipped: number
  failed: number
}

export function createStaticPlaneReaperQueue(deps: StaticPlaneReaperQueueDeps) {
  const log = deps.log ?? ((message: string) => console.log(message))
  const warn = deps.warn ?? ((message: string) => console.warn(message))
  const now = deps.now ?? (() => new Date())
  const intervalMs = deps.intervalMs ?? 24 * 60 * 60 * 1_000
  const windowCap = deps.windowCap ?? DEFAULT_WINDOW_CAP
  const maxAttempts = deps.maxAttempts ?? DEFAULT_MAX_ATTEMPTS
  const retryAfterMs = deps.retryAfterMs ?? DEFAULT_RETRY_AFTER_MS
  const owns = deps.owns ?? (() => true)
  const name = deps.name ?? 'static-plane-reaper-queue'
  let tickInFlight = false
  const keyOf = (w: StaticPlaneReaperWorkspace) => `${w.landscapeId}\u0000${w.versionId}`
  const label = (w: StaticPlaneReaperWorkspace) => `${w.landscapeId}/${w.versionId}`

  async function enqueue(): Promise<number> {
    const slot = quantizeSlot(now(), intervalMs)
    await deps.queue.prune(slot)
    const summary = new Set((await deps.queue.summaryWorkspaces()).map(keyOf))
    if (!summary.size) return 0
    let enqueued = 0
    for (const workspace of await deps.queue.maintainable()) {
      if (!summary.has(keyOf(workspace))) continue
      if (await deps.queue.enqueue(workspace, slot)) enqueued += 1
    }
    return enqueued
  }

  type Unit = { status: 'completed' | 'skipped' | 'failed' }

  async function runUnit(claim: DueWorkClaim): Promise<Unit> {
    const workspace = { landscapeId: claim.landscapeId, versionId: claim.versionId }
    // CLAUDE.md rule 3: `settled` tracks "the row was handed back".
    let settled = false
    try {
      const mode = deps.mode()
      if (mode === 'off') {
        await deps.queue.release(claim, `${name} switched off mid-window`)
        settled = true
        return { status: 'skipped' }
      }
      if (!owns(workspace)) {
        await deps.queue.release(claim, 'not owned by this cell', retryAfterMs)
        settled = true
        return { status: 'skipped' }
      }
      if (claim.attempts > maxAttempts) {
        await deps.queue.complete(claim)
        settled = true
        warn(`[${name}] ${label(workspace)}: gave up for this slot after ${claim.attempts - 1} attempts`)
        return { status: 'skipped' }
      }
      const pass = await deps.run(workspace, mode === 'apply')
      if (!pass.ran) {
        await deps.queue.release(claim, `not run: ${pass.reason}`, retryAfterMs)
        settled = true
        return { status: 'skipped' }
      }
      if (pass.retry) await deps.queue.release(claim, pass.summary.slice(0, 2_000), retryAfterMs)
      else await deps.queue.complete(claim)
      settled = true
      // A refusal, a failed witness or an unreadable root is a WARNING, not a
      // log line (durability review M2): the witness just stopped a
      // destructive change, and the operator owes it a look.
      if (pass.retry) warn(`[${name}] ${pass.summary}`)
      else log(`[${name}] ${pass.summary}`)
      return { status: pass.retry ? 'skipped' : 'completed' }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      warn(`[${name}] ${label(workspace)}: failed: ${message}`)
      if (!settled) {
        await deps.queue.release(claim, message, retryAfterMs).catch((releaseError: unknown) => {
          warn(`[${name}] ${label(workspace)}: the release failed too (the lease returns the row): ${String(releaseError)}`)
        })
        settled = true
      }
      return { status: 'failed' }
    } finally {
      if (!settled) await deps.queue.release(claim, 'unit ended without handing the row back').catch(() => undefined)
    }
  }

  return {
    async tick(): Promise<StaticPlaneReaperQueueTick> {
      const empty = { enqueued: 0, claimed: 0, completed: 0, skipped: 0, failed: 0 }
      if (tickInFlight) return { ran: false, refused: 'tick_in_flight', ...empty }
      if (deps.mode() === 'off') return { ran: false, refused: 'off', ...empty }
      tickInFlight = true
      try {
        const enqueued = await enqueue()
        const claims = await deps.queue.claim(windowCap)
        const units: Unit[] = []
        for (const claim of claims) units.push(await runUnit(claim))
        return {
          ran: true,
          enqueued,
          claimed: claims.length,
          completed: units.filter((u) => u.status === 'completed').length,
          skipped: units.filter((u) => u.status === 'skipped').length,
          failed: units.filter((u) => u.status === 'failed').length,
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
export function staticPlaneReaperDueWorkSeam(db: QueueDb, cellId: string, leaseMs = DEFAULT_CLAIM_LEASE_MS): StaticPlaneReaperQueueSeam {
  return {
    maintainable: () => enumerateMaintainableWorkspaces(db),
    // AND every workspace holding an UNRELEASED tombstone: one demoted
    // mid-run is no longer static, and only a run settles its tombstones.
    summaryWorkspaces: async () => (await db.query<{ landscape_id: string; version_id: string }>(
      `SELECT landscape_id, version_id FROM read_model_static_workspaces
       UNION
       SELECT DISTINCT landscape_id, version_id FROM read_model_static_reaped_documents WHERE released_at IS NULL`,
    )).rows.map((row) => ({ landscapeId: row.landscape_id, versionId: row.version_id })),
    prune: (beforeSlot) => pruneCompletedDueWork(db, STATIC_PLANE_REAPER_JOB, beforeSlot),
    enqueue: (workspace, slot) => enqueueDueWork(
      db, { job: STATIC_PLANE_REAPER_JOB, landscapeId: workspace.landscapeId, versionId: workspace.versionId }, slot),
    claim: (limit) => claimDueWork(db, STATIC_PLANE_REAPER_JOB, cellId, leaseMs, limit),
    complete: (claim) => completeDueWork(db, claim),
    release: (claim, error, retryAfterMs) => releaseDueWork(db, claim, error, retryAfterMs),
  }
}
