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
  releaseDueWork,
  type DueWorkClaim,
} from './dueWork.js'
import { enqueueVersionCopyWork, VERSION_COPY_SLOT } from '../readModel/versionCopyRequest.js'

/**
 * the summary version copy — THE VERSION COPY QUEUE: `readModel/versionCopy.ts`'s job, one copy
 * per unit, as QUEUED maintenance — never on a takeover or recovery path.
 *
 * the two mechanisms kept apart: the due-work ROW excludes a second cell
 * (`claimDueWork`, `FOR UPDATE SKIP LOCKED`, a lease) and is written by the
 * REQUEST, in the request's transaction, so a copy is never owed without its
 * row; the coordinator's per-workspace advisory lock, keyed by the COPY,
 * covers the run. Under both, every write transaction of the run is fenced on
 * the run's `attempt` (`versionCopy.ts`): a run whose lease lapsed and whose
 * row another cell took cannot write past the new attempt.
 *
 * the critical section's duration: the longest write transaction of a
 * run is measured and reported (`maxTransactionMs`), and recorded in
 * an internal measurement record.
 *
 * Any cell may run any copy: the job writes ids minted for the copy, through
 * SQL, and reads its source's pinned chunks — no live repo, no lease of the
 * source. ON BY DEFAULT: a copy the user asked for and nothing runs stays
 * "preparing" for ever. `VERSION_COPY_QUEUE=off` stops it, read at claim time
 * and before every unit.
 *
 * A KILLED RUN (kill -9) leaves its row claimed until the lease lapses
 * (`DEFAULT_CLAIM_LEASE_MS`); the next claim resumes from the ledger — every
 * phase of the job is idempotent on it. A copy that fails `maxAttempts` times,
 * or with a defect no retry fixes, is marked failed (`markFailed`): its version
 * reads `copy-failed`, and the user deletes it.
 */

export const VERSION_COPY_QUEUE_JOB = 'version_copy' as const

/** Read at CLAIM time and before every unit, never at boot. */
export const VERSION_COPY_QUEUE_ENV = 'VERSION_COPY_QUEUE'

export { VERSION_COPY_SLOT }

export const DEFAULT_WINDOW_CAP = 1
/** Above a run at 100 000 objects. */
export const DEFAULT_CLAIM_LEASE_MS = 30 * 60 * 1_000
export const DEFAULT_MAX_ATTEMPTS = 5
export const DEFAULT_RETRY_AFTER_MS = 60 * 1_000

export interface VersionCopyWorkspace {
  landscapeId: string
  versionId: string
}

export type VersionCopyPassOutcome =
  | { ran: true; outcome: 'published' | 'not-applicable'; summary: string }
  | { ran: false; reason: string }

export type VersionCopyFailureKind = 'defect' | 'fenced' | 'busy' | 'transient'

export interface VersionCopyQueueSeam {
  /** Copies still preparing: re-enqueued (idempotent) on every tick. */
  owedCopies(): Promise<VersionCopyWorkspace[]>
  enqueue(workspace: VersionCopyWorkspace): Promise<boolean>
  claim(limit: number): Promise<DueWorkClaim[]>
  complete(claim: DueWorkClaim): Promise<void>
  release(claim: DueWorkClaim, error: string, retryAfterMs?: number): Promise<void>
  releaseUncounted(claim: DueWorkClaim, reason: string, retryAfterMs?: number): Promise<void>
  markFailed(workspace: VersionCopyWorkspace, error: string): Promise<boolean>
}

export interface VersionCopyQueueDeps {
  readonly queue: VersionCopyQueueSeam
  readonly killSwitch: () => boolean
  readonly run: (workspace: VersionCopyWorkspace) => Promise<VersionCopyPassOutcome>
  /** How an error the run threw is to be treated. */
  readonly classify: (error: unknown) => VersionCopyFailureKind
  readonly windowCap?: number
  readonly maxAttempts?: number
  readonly retryAfterMs?: number
  readonly log?: (message: string) => void
  readonly warn?: (message: string) => void
}

export interface VersionCopyQueueUnit extends VersionCopyWorkspace {
  status: 'ran' | 'skipped' | 'failed'
  outcome?: 'published' | 'not-applicable' | 'marked-failed' | 'fenced'
  reason?: string
}

export interface VersionCopyQueueTick {
  ran: boolean
  refused?: 'tick_in_flight' | 'kill_switch'
  enqueued: number
  claimed: number
  published: number
  failed: number
  units: VersionCopyQueueUnit[]
}

export function createVersionCopyQueue(deps: VersionCopyQueueDeps): { tick(): Promise<VersionCopyQueueTick> } {
  const log = deps.log ?? ((message: string) => console.log(message))
  const warn = deps.warn ?? ((message: string) => console.warn(message))
  const windowCap = deps.windowCap ?? DEFAULT_WINDOW_CAP
  const maxAttempts = deps.maxAttempts ?? DEFAULT_MAX_ATTEMPTS
  const retryAfterMs = deps.retryAfterMs ?? DEFAULT_RETRY_AFTER_MS
  const label = (workspace: VersionCopyWorkspace) => `${workspace.landscapeId}/${workspace.versionId}`
  let tickInFlight = false

  async function runUnit(claim: DueWorkClaim): Promise<VersionCopyQueueUnit> {
    const workspace = { landscapeId: claim.landscapeId, versionId: claim.versionId }
    // CLAUDE.md rule 3: `settled` is "the row was handed back".
    let settled = false
    const complete = async () => { await deps.queue.complete(claim); settled = true }
    try {
      if (!deps.killSwitch()) {
        await deps.queue.releaseUncounted(claim, 'version copy queue switched off mid-window')
        settled = true
        return { ...workspace, status: 'skipped', reason: 'kill_switch' }
      }
      if (claim.attempts > maxAttempts) {
        await deps.queue.markFailed(workspace, `gave up after ${claim.attempts - 1} attempts`)
        await complete()
        warn(`[version-copy-queue] ${label(workspace)}: marked failed after ${claim.attempts - 1} attempts`)
        return { ...workspace, status: 'failed', outcome: 'marked-failed', reason: 'too_many_attempts' }
      }
      const pass = await deps.run(workspace)
      if (!pass.ran) {
        await deps.queue.releaseUncounted(claim, `not run: ${pass.reason}`, retryAfterMs)
        settled = true
        return { ...workspace, status: 'skipped', reason: pass.reason }
      }
      await complete()
      log(`[version-copy-queue] ${pass.summary}`)
      return { ...workspace, status: 'ran', outcome: pass.outcome }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const kind = deps.classify(error)
      warn(`[version-copy-queue] ${label(workspace)}: ${kind} failure: ${message}`)
      if (!settled) {
        try {
          if (kind === 'defect') {
            await deps.queue.markFailed(workspace, message)
            await complete()
            return { ...workspace, status: 'failed', outcome: 'marked-failed', reason: message }
          }
          if (kind === 'busy') {
            await deps.queue.releaseUncounted(claim, `busy: ${message}`, retryAfterMs)
            settled = true
            return { ...workspace, status: 'skipped', reason: message }
          }
          if (kind === 'fenced') {
            // Deleted, published by another attempt, or superseded. NOT
            // completed: a superseded run's row may be the one a LIVE attempt
            // holds now (review, locks lens I1: completing it stranded the
            // copy in `preparing` for ever). Handed back only while this cell
            // still holds it; a copy that is gone or published is no longer
            // owed, so nothing re-enqueues it.
            await deps.queue.releaseUncounted(claim, `fenced: ${message}`, retryAfterMs)
            settled = true
            return { ...workspace, status: 'skipped', outcome: 'fenced', reason: message }
          }
          await deps.queue.release(claim, message, retryAfterMs)
          settled = true
        } catch (handBackError) {
          warn(`[version-copy-queue] ${label(workspace)}: the hand-back failed too (the lease returns the row): ${String(handBackError)}`)
        }
      }
      return { ...workspace, status: 'failed', reason: message }
    } finally {
      if (!settled) {
        await deps.queue.release(claim, 'unit ended without handing the row back').catch(() => undefined)
      }
    }
  }

  return {
    async tick(): Promise<VersionCopyQueueTick> {
      const empty = { enqueued: 0, claimed: 0, published: 0, failed: 0, units: [] }
      if (tickInFlight) return { ran: false, refused: 'tick_in_flight', ...empty }
      if (!deps.killSwitch()) return { ran: false, refused: 'kill_switch', ...empty }
      tickInFlight = true
      try {
        let enqueued = 0
        for (const workspace of await deps.queue.owedCopies()) {
          if (await deps.queue.enqueue(workspace)) enqueued += 1
        }
        const claims = await deps.queue.claim(windowCap)
        const units: VersionCopyQueueUnit[] = []
        // ONE AT A TIME: a run's peak is one document's WASM, or one page.
        for (const claim of claims) units.push(await runUnit(claim))
        return {
          ran: true,
          enqueued,
          claimed: claims.length,
          published: units.filter((unit) => unit.outcome === 'published').length,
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

/** The orphan sweep runs at most this often per cell (review round 2: it is
 * two whole-table anti-joins, not something to run on every 5 s tick). */
export const ORPHAN_SWEEP_INTERVAL_MS = 10 * 60 * 1_000
let lastSweepAt = 0

/** A copy whose version is gone another way than `deleteVersion` (a
 * landscape deleted: its versions cascade, the ledger has no foreign key to
 * them) is swept with its kept bytes, which would otherwise grow with every
 * later delete of its source. */
async function sweepOrphans(db: QueueDb): Promise<void> {
  await db.query(
    `DELETE FROM read_model_version_copies copy
      WHERE NOT EXISTS (SELECT 1 FROM versions version
                         WHERE version.landscape_id = copy.landscape_id AND version.id = copy.version_id)`)
  await db.query(
    `DELETE FROM read_model_version_copy_chunks kept
      WHERE NOT EXISTS (SELECT 1 FROM read_model_version_copies copy
                         WHERE copy.landscape_id = kept.landscape_id AND copy.version_id = kept.version_id)`)
}

/** Test seam: the next tick sweeps. */
export function resetVersionCopyOrphanSweepForTest(): void {
  lastSweepAt = 0
}

/** The production seam: the real `dueWork.ts` statements. */
export function versionCopyDueWorkSeam(
  db: QueueDb,
  cellId: string,
  markFailed: (workspace: VersionCopyWorkspace, error: string) => Promise<boolean>,
  leaseMs = DEFAULT_CLAIM_LEASE_MS,
): VersionCopyQueueSeam {
  return {
    owedCopies: async () => {
      if (Date.now() - lastSweepAt >= ORPHAN_SWEEP_INTERVAL_MS) {
        lastSweepAt = Date.now()
        await sweepOrphans(db)
      }
      // A copy still taking its cut is not owed yet (the request enqueues it
      // once the cut is whole); one whose request died mid-cut is, after the
      // request could have finished.
      return (await db.query<{ landscape_id: string; version_id: string }>(
        `SELECT landscape_id, version_id FROM read_model_version_copies
          WHERE state = 'preparing' AND (phase <> 'cutting' OR requested_at < now() - interval '10 minutes')
          ORDER BY requested_at`,
      )).rows.map((row) => ({ landscapeId: row.landscape_id, versionId: row.version_id }))
    },
    // REOPENS a completed row of a copy still preparing (a row completed by a
    // run that turned out not to have finished it would otherwise strand the
    // copy: the slot is fixed and `ON CONFLICT DO NOTHING` never revives it).
    enqueue: (workspace) => enqueueVersionCopyWork(db, workspace),
    claim: (limit) => claimDueWork(db, VERSION_COPY_QUEUE_JOB, cellId, leaseMs, limit),
    complete: (claim) => completeDueWork(db, claim),
    release: (claim, error, retryAfterMs) => releaseDueWork(db, claim, error, retryAfterMs),
    // ONE statement, only while this cell still holds the claim (the
    // catch-up queue's locks review N4).
    releaseUncounted: async (claim, reason, retryAfterMs) => {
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
    markFailed,
  }
}

/** ON unless the environment says `off`, read on every call. */
export function versionCopyQueueEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env[VERSION_COPY_QUEUE_ENV] ?? '').trim().toLowerCase() !== 'off'
}
