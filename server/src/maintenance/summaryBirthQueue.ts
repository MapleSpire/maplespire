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
 * the born-summary promotion — THE BORN-SUMMARY PROMOTION, QUEUED AND RUN BY THE OWNER.
 *
 * ── WHY A QUEUE ──
 *
 * the born-summary workspace promoted a born-summary workspace inside `POST /api/landscapes`.
 * Under sync cells (`SYNC_CELL_OWNERSHIP=on`, the production topology) that
 * request is not cell-routed and the process serving it holds no lease on a
 * workspace it created a millisecond earlier: `ProjectorFleet.ensure` threw
 * `ProjectorOwnershipError` and EVERY birth answered 409, leaving an ordinary
 * landscape. The promotion
 * needs the OWNER's live repo, its projector and its peer census, so it is
 * handed to the owner: the request writes a durable row
 * (`summary_birth_requests`) IN THE SAME TRANSACTION as the landscape and its
 * version, and answers at once; whichever cell holds — or later acquires — the
 * workspace's lease runs the promotion from that row. Without cells the local
 * process owns everything and runs it the same way.
 *
 * While the row is `pending` the workspace is listed « En préparation… » and
 * its root is not handed out (`GET /api/automerge/root` answers 409
 * `preparing`), so no client can open it. A socket a client binds to it before
 * its root fetch is refused still counts in the peer census; such a socket can
 * know none of its documents, and the runner waits it out rather than refusing
 * the birth ({@link SUMMARY_BIRTH_WAITED}).
 *
 * ── WHAT MAKES IT EXACTLY ONCE ──
 *
 * Three independent things, none of which trusts the process that started:
 *
 *  1. The ROW is claimed with a lease (`claimed_until`) and a `generation`
 *     bumped by every claim. A run renews its lease while it works; a killed
 *     run's lease lapses and another claim takes it. `finish` is fenced on the
 *     generation AND `state = 'pending'`, and writes the audit line in the same
 *     transaction only when it moved the row — so the line exists exactly once,
 *     whoever finishes and however many runs started.
 *  2. The PROMOTION cannot apply twice: the primitive takes the workspace's
 *     lifecycle apply lock (a Postgres advisory lock, cluster-wide) and refuses
 *     `already-summary` once a static row exists — a second write head is the
 *     one irreversible mistake (`promoteSummaryWorkspace.ts`).
 *  3. A run never decides from what it remembers: every unit first reads the
 *     static row. None → promote. One → the workspace is either finished
 *     (`not-hybrid` from the repair door: the root is summary) or HYBRID (a
 *     run died between the primitive's COMMIT and its root flip), and the
 *     repair door finishes the root half — it mints nothing and adopts the
 *     committed write head. A hybrid workspace is never a terminal state here:
 *     it stays `pending` (shown « En préparation… ») until the repair lands.
 *
 * ── RESUMING ──
 *
 * At boot a cell hands back every row still claimed under ITS OWN cell id
 * (`releaseOwnClaims`): with a stable `SYNC_CELL_ID` (the StatefulSet pod name,
 * the compose service), a restarted or recreated cell resumes at once instead
 * of waiting out its predecessor's lease. Any other process — a different cell
 * that acquired the lease, or a single process whose id is random — resumes
 * when the lease lapses ({@link SUMMARY_BIRTH_LEASE_MS}). Two processes running
 * under one cell id at the same moment would defeat the boot release; the
 * lifecycle lock and `already-summary` still forbid a second promotion.
 */

import type { Pool } from 'pg'
import type { Queryable } from '../readModel/types.js'
import type { WorkspaceKey } from '../readModel/projector.js'
import type { AuditEvent } from '../auth/audit.js'
import type {
  PromotionBlockerCode,
  SummaryFlagRepairReport,
  SummaryPromotionReport,
} from './promoteSummaryWorkspace.js'
import { SUMMARY_BIRTH_TRANSIENT_BLOCKERS, summaryBirthAuditEvent, type SummaryBirthFinal } from './summaryBirth.js'

/** The claim lease. A run renews it every {@link SUMMARY_BIRTH_RENEW_MS} while
 * it works, so it bounds how long a KILLED run's row waits for another cell,
 * not how long a run may take. */
export const SUMMARY_BIRTH_LEASE_MS = 60_000
export const SUMMARY_BIRTH_RENEW_MS = 15_000
/** Pause before a transient refusal is retried. */
export const SUMMARY_BIRTH_RETRY_MS = 2_000
/** Thrown failures (not refusals) a non-hybrid birth tolerates before it is
 * given up as `failed`. A hybrid one is never given up. */
export const SUMMARY_BIRTH_MAX_ATTEMPTS = 5
/** How long transient refusals (the read model not caught up, another door in
 * flight) are waited out, from the REQUEST, before the birth is refused and
 * the workspace left ordinary. A literal: the measured happy path is one
 * attempt. */
export const SUMMARY_BIRTH_GIVE_UP_MS = 10 * 60_000
/** A hybrid workspace's repair is retried with this ceiling between tries. */
export const SUMMARY_BIRTH_MAX_BACKOFF_MS = 5 * 60_000

/** `SUMMARY_BIRTH_QUEUE=off` stops the runner (read at every tick). ON by
 * default: a birth the operator asked for and nothing runs stays « En
 * préparation… » for ever. */
export const SUMMARY_BIRTH_QUEUE_ENV = 'SUMMARY_BIRTH_QUEUE'
export function summaryBirthQueueEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[SUMMARY_BIRTH_QUEUE_ENV]?.trim().toLowerCase() !== 'off'
}

// ============================================================================
// The request and the listing (the table: `summaryBirthSchema.ts`)
// ============================================================================

export { ensureSummaryBirthSchema, summaryBirthPending } from './summaryBirthSchema.js'

export interface SummaryBirthRequestInput {
  workspace: WorkspaceKey
  name: string
  orgId: string | null
  requestedBy: string
}

/** Written by the CREATION, in its transaction: a born-summary landscape never
 * exists without the row that owes its promotion. */
export async function enqueueSummaryBirth(tx: Queryable, input: SummaryBirthRequestInput): Promise<void> {
  await tx.query(
    `INSERT INTO summary_birth_requests (version_id, landscape_id, name, org_id, requested_by)
     VALUES ($1, $2, $3, $4, $5)`,
    [input.workspace.versionId, input.workspace.landscapeId, input.name, input.orgId, input.requestedBy],
  )
}

export type SummaryBirthState = 'pending' | 'applied' | 'refused' | 'failed'

export interface SummaryBirthStatus {
  versionId: string
  state: SummaryBirthState
  /** Why a birth ended ordinary (`refused` / `failed`), for the creator. */
  reason: string | null
}

/** The birth state of these versions (absent: never born summary). */
export async function summaryBirthStatuses(db: Queryable, versionIds: readonly string[]): Promise<Map<string, SummaryBirthStatus>> {
  const found = new Map<string, SummaryBirthStatus>()
  if (versionIds.length === 0) return found
  const { rows } = await db.query<{ version_id: string; state: SummaryBirthState; reason: string | null }>(
    `SELECT version_id, state, outcome->>'reason' AS reason
       FROM summary_birth_requests WHERE version_id = ANY($1::text[])`,
    [versionIds],
  )
  for (const row of rows) found.set(row.version_id, { versionId: row.version_id, state: row.state, reason: row.reason })
  return found
}


// ============================================================================
// The store: claim, renew, release, finish — every write fenced
// ============================================================================

export interface SummaryBirthClaim {
  workspace: WorkspaceKey
  name: string
  orgId: string | null
  requestedBy: string
  requestedAt: Date
  /** The fencing token of THIS claim. */
  generation: string
  /** Every claim so far, this one included. */
  runs: number
  /** Counted failures before this claim. */
  attempts: number
  /** Ages AT THE CLAIM, both measured by the database's clock (never mixed
   * with this process's): since the request, and since the first claim. */
  requestAgeMs: number
  firstClaimAgeMs: number
}

export interface SummaryBirthFinish {
  state: Exclude<SummaryBirthState, 'pending'>
  outcome: Record<string, unknown>
  audit: AuditEvent
}

export interface SummaryBirthStore {
  /** Pending rows nobody holds (unclaimed, or a lapsed lease), oldest first. */
  candidates(limit: number): Promise<WorkspaceKey[]>
  claim(workspace: WorkspaceKey): Promise<SummaryBirthClaim | null>
  /** FALSE when the claim is no longer this run's. */
  renew(claim: SummaryBirthClaim): Promise<boolean>
  release(claim: SummaryBirthClaim, args: { reason: string; retryAfterMs: number; counted: boolean }): Promise<void>
  /** TRUE when THIS call moved the row out of `pending` (and wrote the audit
   * line, in the same transaction). */
  finish(claim: SummaryBirthClaim, finish: SummaryBirthFinish): Promise<boolean>
  /** `read_model_static_workspaces.source`, or null. */
  staticSource(workspace: WorkspaceKey): Promise<string | null>
  /** Resume on boot: hand back the rows this cell id still holds. */
  releaseOwnClaims(): Promise<number>
}

const CLAIM_COLUMNS = `landscape_id, version_id, name, org_id, requested_by, requested_at,
  generation::text AS generation, runs, attempts,
  floor(extract(epoch FROM now() - requested_at) * 1000)::bigint AS request_age_ms,
  floor(extract(epoch FROM now() - first_claimed_at) * 1000)::bigint AS first_claim_age_ms`

interface ClaimRow extends Record<string, unknown> {
  landscape_id: string
  version_id: string
  name: string
  org_id: string | null
  requested_by: string
  requested_at: Date
  generation: string
  runs: number
  attempts: number
  request_age_ms: string
  first_claim_age_ms: string
}

const claimOf = (row: ClaimRow): SummaryBirthClaim => ({
  requestAgeMs: Number(row.request_age_ms),
  firstClaimAgeMs: Number(row.first_claim_age_ms),
  workspace: { landscapeId: row.landscape_id, versionId: row.version_id },
  name: row.name,
  orgId: row.org_id,
  requestedBy: row.requested_by,
  requestedAt: new Date(row.requested_at),
  generation: row.generation,
  runs: Number(row.runs),
  attempts: Number(row.attempts),
})

/** The production store: one statement per step, except `finish` (row + audit
 * line in one transaction). */
export function summaryBirthPgStore(pool: Pool, cellId: string, leaseMs = SUMMARY_BIRTH_LEASE_MS): SummaryBirthStore {
  return {
    candidates: async (limit) => (await pool.query<{ landscape_id: string; version_id: string }>(
      `SELECT landscape_id, version_id FROM summary_birth_requests
        WHERE state = 'pending' AND (claimed_until IS NULL OR claimed_until < now())
        ORDER BY requested_at, version_id LIMIT $1`,
      [limit],
    )).rows.map((row) => ({ landscapeId: row.landscape_id, versionId: row.version_id })),
    claim: async (workspace) => {
      const { rows } = await pool.query<ClaimRow>(
        `UPDATE summary_birth_requests
            SET claimed_by = $3,
                claimed_until = now() + ($4::bigint * interval '1 millisecond'),
                generation = generation + 1,
                runs = runs + 1,
                first_claimed_at = coalesce(first_claimed_at, now())
          WHERE version_id = $1 AND landscape_id = $2 AND state = 'pending'
            AND (claimed_until IS NULL OR claimed_until < now())
          RETURNING ${CLAIM_COLUMNS}`,
        [workspace.versionId, workspace.landscapeId, cellId, Math.floor(leaseMs)],
      )
      return rows[0] ? claimOf(rows[0]) : null
    },
    renew: async (claim) => (await pool.query(
      `UPDATE summary_birth_requests
          SET claimed_until = now() + ($4::bigint * interval '1 millisecond')
        WHERE version_id = $1 AND generation = $2::bigint AND claimed_by = $3 AND state = 'pending'`,
      [claim.workspace.versionId, claim.generation, cellId, Math.floor(leaseMs)],
    )).rowCount === 1,
    release: async (claim, { reason, retryAfterMs, counted }) => {
      await pool.query(
        `UPDATE summary_birth_requests
            SET claimed_by = NULL,
                claimed_until = now() + ($4::bigint * interval '1 millisecond'),
                last_error = $5,
                attempts = attempts + $6
          WHERE version_id = $1 AND generation = $2::bigint AND claimed_by = $3 AND state = 'pending'`,
        [claim.workspace.versionId, claim.generation, cellId, Math.max(0, Math.floor(retryAfterMs)),
          reason.slice(0, 2_000), counted ? 1 : 0],
      )
    },
    finish: async (claim, { state, outcome, audit }) => {
      const client = await pool.connect()
      let failure: Error | undefined
      try {
        await client.query('BEGIN')
        const moved = await client.query(
          `UPDATE summary_birth_requests
              SET state = $3, outcome = $4::jsonb, completed_at = now(), completed_by = $5,
                  claimed_by = NULL, claimed_until = NULL
            WHERE version_id = $1 AND generation = $2::bigint AND state = 'pending'`,
          [claim.workspace.versionId, claim.generation, state, JSON.stringify(outcome), cellId],
        )
        if (moved.rowCount !== 1) {
          await client.query('ROLLBACK')
          return false
        }
        await client.query(
          `INSERT INTO audit_log (org_id, actor_user_id, impersonator_user_id, action, target_kind, target_id, detail)
           VALUES ($1, $2, NULL, $3, $4, $5, $6)`,
          [audit.orgId ?? null, audit.actorUserId, audit.action, audit.targetKind, audit.targetId,
            audit.detail === undefined ? null : JSON.stringify(audit.detail)],
        )
        await client.query('COMMIT')
        return true
      } catch (error) {
        failure = error instanceof Error ? error : new Error(String(error))
        // A client handed back inside an open transaction would carry this
        // row's lock to its next borrower; a failed ROLLBACK destroys it.
        await client.query('ROLLBACK').catch((rollbackError: unknown) => {
          failure = rollbackError instanceof Error ? rollbackError : failure
        })
        throw error
      } finally {
        client.release(failure)
      }
    },
    staticSource: async (workspace) => (await pool.query<{ source: string }>(
      'SELECT source FROM read_model_static_workspaces WHERE landscape_id = $1 AND version_id = $2',
      [workspace.landscapeId, workspace.versionId],
    )).rows[0]?.source ?? null,
    releaseOwnClaims: async () => (await pool.query(
      `UPDATE summary_birth_requests SET claimed_by = NULL, claimed_until = NULL
        WHERE claimed_by = $1 AND state = 'pending'`,
      [cellId],
    )).rowCount ?? 0,
  }
}


// ============================================================================
// The runner
// ============================================================================

export interface SummaryBirthQueueDeps {
  store: SummaryBirthStore
  /** Does THIS process hold the workspace's lease? (`() => true` without cells.) */
  owns: (workspace: WorkspaceKey) => boolean
  /** FALSE stops claiming (`SUMMARY_BIRTH_QUEUE=off`, the server stopping). */
  killSwitch: () => boolean
  /** Attach the ordinary projector (a never-opened workspace is never
   * projected, and the promotion's seals refuse it). */
  prepare: (workspace: WorkspaceKey) => Promise<void>
  /** One APPLY of the promotion primitive. The options are the queue's to
   * set, typed `false`: a birth never overrides the quiesce. */
  promote: (workspace: WorkspaceKey, options: { allowConnectedPeers: false }) => Promise<SummaryPromotionReport>
  /** One APPLY of the flag-repair door (finishes a HYBRID workspace). */
  repair: (workspace: WorkspaceKey) => Promise<SummaryFlagRepairReport>
  /** Make the summary root DURABLE before a completion is recorded from it:
   * the repair door answers `not-hybrid` from the LIVE handle, and a root
   * flipped in memory whose flush failed is not a summary root in storage. */
  confirmDurable: (workspace: WorkspaceKey) => Promise<void>
  /** The thrown error means "this cell does not own it (any more)". */
  isOwnershipError?: (error: unknown) => boolean
  cellId: string
  now?: () => number
  renewMs?: number
  retryMs?: number
  maxAttempts?: number
  giveUpMs?: number
  maxBackoffMs?: number
  /** Candidates examined per tick (oldest first, cluster-wide). */
  windowCap?: number
  log?: (message: string) => void
  warn?: (message: string) => void
}

/** Thrown by a step when this process cannot run it YET (the repo or the
 * projector fleet still warming up, the server stopping): retried, never
 * counted as a failure. */
export class SummaryBirthNotReadyError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SummaryBirthNotReadyError'
  }
}

export type SummaryBirthUnitResult =
  | { workspace: WorkspaceKey; result: 'finished'; state: Exclude<SummaryBirthState, 'pending'>; via: string; recorded: boolean }
  | { workspace: WorkspaceKey; result: 'retry'; reason: string; counted: boolean }
  | { workspace: WorkspaceKey; result: 'not-owned' }

export interface SummaryBirthTick {
  ran: boolean
  refused?: 'tick_in_flight' | 'kill_switch'
  candidates: number
  units: SummaryBirthUnitResult[]
}

const label = (workspace: WorkspaceKey) => `${workspace.landscapeId}/${workspace.versionId}`

/** Refusals a birth NEVER gives up on: another door holds the workspace
 * (`promotion-in-flight` — it may be about to commit, so "no static row now"
 * proves nothing), or a static row appeared (`already-summary` — the next unit
 * takes the completed or hybrid branch). */
export const SUMMARY_BIRTH_NEVER_GIVEN_UP: ReadonlySet<PromotionBlockerCode> = new Set([
  'already-summary',
  'promotion-in-flight',
])

/**
 * Refusals a QUEUED birth waits out, until {@link SUMMARY_BIRTH_GIVE_UP_MS}
 * from its first claim — never overrides:
 *  - the born-summary workspace transient set (`SUMMARY_BIRTH_TRANSIENT_BLOCKERS`);
 *  - the quiesce (`peers-connected`, `quiesce-unproven`): the census counts the
 *    owner cell's UNROUTED sockets server-wide and any socket a client bound
 *    to the workspace before its root fetch was refused — sockets that cannot
 *    know a document of it. In-request, a refusal could only be reported; a
 *    queued birth can wait;
 *  - `claim-coverage-missing`: the row commits with the version, BEFORE the
 *    creation's claims and coverage marker are written;
 *  - `witness-moved`: something changed under the promotion, a document admitted
 *    before its mark included. Its message says to run it again.
 */
export const SUMMARY_BIRTH_WAITED: ReadonlySet<PromotionBlockerCode> = new Set([
  ...SUMMARY_BIRTH_TRANSIENT_BLOCKERS,
  ...SUMMARY_BIRTH_NEVER_GIVEN_UP,
  'peers-connected',
  'quiesce-unproven',
  'claim-coverage-missing',
  'witness-moved',
])

export type BirthRefusalClass = 'never-give-up' | 'wait' | 'refuse'

/** What a birth does with a promotion's blocker codes. Pure. */
export function classifyBirthRefusal(codes: readonly PromotionBlockerCode[]): BirthRefusalClass {
  if (codes.length === 0) return 'refuse'
  if (codes.some((code) => SUMMARY_BIRTH_NEVER_GIVEN_UP.has(code)) && codes.every((code) => SUMMARY_BIRTH_WAITED.has(code))) {
    return 'never-give-up'
  }
  return codes.every((code) => SUMMARY_BIRTH_WAITED.has(code)) ? 'wait' : 'refuse'
}

/** A store write of the runner itself (hand-back, finish) threw. */
class SummaryBirthBookkeepingError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause })
  }
}
const bookkeeping = async <T>(step: () => Promise<T>): Promise<T> => {
  try {
    return await step()
  } catch (error) {
    throw new SummaryBirthBookkeepingError(error)
  }
}

/** Repair-door codes that only mean "not now": another lifecycle door holds
 * the workspace, or a witness moved under the plan. */
const REPAIR_WAITS = new Set(['lifecycle-in-flight', 'witness-moved'])

export function createSummaryBirthQueue(deps: SummaryBirthQueueDeps): {
  tick(): Promise<SummaryBirthTick>
  /** Boot: hand back this cell id's own claims (see the module header). */
  resume(): Promise<number>
  /** Shutdown: resolves when the tick in flight (if any) has ended. */
  drain(): Promise<void>
} {
  const now = deps.now ?? Date.now
  const renewMs = deps.renewMs ?? SUMMARY_BIRTH_RENEW_MS
  const retryMs = deps.retryMs ?? SUMMARY_BIRTH_RETRY_MS
  const maxAttempts = deps.maxAttempts ?? SUMMARY_BIRTH_MAX_ATTEMPTS
  const giveUpMs = deps.giveUpMs ?? SUMMARY_BIRTH_GIVE_UP_MS
  const maxBackoffMs = deps.maxBackoffMs ?? SUMMARY_BIRTH_MAX_BACKOFF_MS
  const windowCap = deps.windowCap ?? 64
  const log = deps.log ?? ((message: string) => console.log(message))
  const warn = deps.warn ?? ((message: string) => console.warn(message))
  const isOwnershipError = deps.isOwnershipError ?? (() => false)
  let inFlight: Promise<SummaryBirthTick> | null = null

  const backoff = (attempts: number) => Math.min(maxBackoffMs, retryMs * 2 ** Math.min(attempts, 16))

  async function runUnit(claim: SummaryBirthClaim): Promise<SummaryBirthUnitResult> {
    const { workspace } = claim
    const startedAt = now()
    // Both ages from the database's clock at the claim, plus this run's own.
    const sinceFirstClaim = () => claim.firstClaimAgeMs + (now() - startedAt)
    const sinceRequest = () => claim.requestAgeMs + (now() - startedAt)
    // CLAUDE.md rule 3: `settled` is "the row was handed back or finished";
    // the `finally` hands it back otherwise. EVERY hand-back below is AWAITED
    // inside the try (`return await`): a bare `return release()` lets the
    // `finally` run before it lands and send a second, racing release
    //.
    let settled = false
    let lost = false
    const heartbeat = setInterval(() => {
      void deps.store.renew(claim).then((held) => {
        if (!held && !lost) {
          lost = true
          warn(`[summary-birth-queue] ${label(workspace)}: this run no longer holds the row (its lease lapsed and another run took it, or it was finished or deleted)`)
        }
      }, (error: unknown) => warn(`[summary-birth-queue] ${label(workspace)}: lease renewal failed: ${String(error)}`))
    }, renewMs)
    heartbeat.unref?.()
    const release = async (reason: string, delayMs: number, counted: boolean): Promise<SummaryBirthUnitResult> => {
      await bookkeeping(() => deps.store.release(claim, { reason, retryAfterMs: delayMs, counted }))
      settled = true
      return { workspace, result: 'retry', reason, counted }
    }
    const finish = async (
      state: Exclude<SummaryBirthState, 'pending'>,
      via: string,
      facts: Omit<SummaryBirthFinal, 'state' | 'via' | 'runs' | 'elapsedMs' | 'cellId'>,
    ): Promise<SummaryBirthUnitResult> => {
      const final: SummaryBirthFinal = {
        ...facts, state, via, runs: claim.runs, elapsedMs: sinceRequest(), cellId: deps.cellId,
      }
      const recorded = await bookkeeping(() => deps.store.finish(claim, {
        state,
        outcome: { via, ...facts, runs: claim.runs, cellId: deps.cellId },
        audit: summaryBirthAuditEvent({
          actorUserId: claim.requestedBy, orgId: claim.orgId, workspace, name: claim.name, final,
        }),
      }))
      settled = true
      const line = `[summary-birth-queue] ${label(workspace)}: ${state} (${via}) after ${claim.runs} run(s)`
      if (!recorded) warn(`${line} — NOT recorded: this run no longer holds the row (another run holds or finished it, or it was deleted)`)
      else if (state === 'applied') log(line)
      else warn(`${line}: ${facts.reason ?? ''}`)
      return { workspace, result: 'finished', state, via, recorded }
    }

    try {
      if (!deps.owns(workspace)) {
        await release('not owned by this cell', 0, false)
        return { workspace, result: 'not-owned' }
      }
      const staticSource = await deps.store.staticSource(workspace)
      if (staticSource !== null) {
        // Finished, or HYBRID (a run died between the COMMIT and the flip).
        // The repair door tells the two apart under the lifecycle lock.
        const report = await deps.repair(workspace)
        if (report.applied) {
          return await finish('applied', 'repair', { writeHeadUrl: report.applied.writeHeadUrl, staticSource })
        }
        const codes = report.blockers.map((blocker) => blocker.code)
        if (codes.length === 1 && codes[0] === 'not-hybrid' && (await deps.store.staticSource(workspace)) !== null) {
          // A static row and a summary root: a previous run completed and
          // died before it could record it. Recorded only once the root is
          // DURABLE — the door read it from the live handle.
          await deps.confirmDurable(workspace)
          return await finish('applied', 'already-complete', { writeHeadUrl: report.witnesses.rootWriteHeadUrl, staticSource })
        }
        if (codes.length > 0 && codes.every((code) => REPAIR_WAITS.has(code) || code === 'not-hybrid')) {
          return await release(`repair waits: ${codes.join(', ')}`, retryMs, false)
        }
        // Never given up: a hybrid workspace drops a classic tab's registry
        // writes until it is finished. Loud, backed off, still owed.
        const reason = `the workspace is HYBRID and its repair was refused (${codes.join(', ') || 'no blocker'}); `
          + 'still owed — fsck, then repair-summary-flag, if it persists'
        console.error(`[summary-birth-queue] ${label(workspace)}: ${reason}`)
        return await release(reason, backoff(claim.attempts + 1), true)
      }

      await deps.prepare(workspace)
      const report = await deps.promote(workspace, { allowConnectedPeers: false })
      if (report.applied && report.blockers.length === 0) {
        return await finish('applied', 'promote', {
          writeHeadUrl: report.applied.writeHeadUrl,
          allowListSize: report.applied.allowListSize,
          fenceWaitMs: report.applied.fenceWaitMs,
          staticSource: report.applied.staticSource,
        })
      }
      const codes = report.blockers.map((blocker) => blocker.code)
      const blockers = [...new Set(codes)]
      const verdict = classifyBirthRefusal(codes)
      if (verdict === 'never-give-up') {
        if (codes.includes('already-summary') && (await deps.store.staticSource(workspace)) === null) {
          // A summary root with NO static row: not a state a birth makes (a
          // hand-edited root?). Owed, but backed off and counted, never a
          // full evidence pass every two seconds.
          const reason = 'already-summary with no static row — not a state a promotion leaves; run fsck'
          console.error(`[summary-birth-queue] ${label(workspace)}: ${reason}`)
          return await release(reason, backoff(claim.attempts + 1), true)
        }
        return await release(`waits: ${blockers.join(', ')}`, retryMs, false)
      }
      if (verdict === 'wait' && sinceFirstClaim() < giveUpMs) {
        return await release(`waits: ${blockers.join(', ')}`, retryMs, false)
      }
      // A real refusal (or waited ones past the deadline). Ordinary only if
      // nothing static was committed — otherwise the next unit takes the
      // completed / hybrid branch.
      if ((await deps.store.staticSource(workspace)) !== null) {
        return await release(`refused (${blockers.join(', ') || 'no blocker'}) with a static row present`, 0, false)
      }
      const reason = codes.length === 0
        ? 'the promotion applied nothing and named no blocker'
        : `refused: ${blockers.join(', ')}${verdict === 'wait' ? ` (still refused ${Math.round(sinceFirstClaim() / 1000)} s after the first attempt)` : ''}`
      return await finish('refused', 'promote', { reason, blockers })
    } catch (error) {
      // The ROW's bookkeeping failed, not the promotion: never classified as
      // a failed run (the `finally` hands the row back).
      if (error instanceof SummaryBirthBookkeepingError) throw error.cause
      const message = error instanceof Error ? error.message : String(error)
      if (error instanceof SummaryBirthNotReadyError) {
        return await release(`not ready: ${message}`, retryMs, false)
      }
      if (isOwnershipError(error) || !deps.owns(workspace)) {
        return await release(`ownership moved: ${message}`, 0, false)
      }
      warn(`[summary-birth-queue] ${label(workspace)}: run ${claim.runs} failed: ${message}`)
      const attempts = claim.attempts + 1
      // Given up only when BOTH the count and the time say so: a burst of
      // thrown transients (a compaction, an admission refusal, a shutdown
      // race) must not make an « espace entreprise » ordinary in a minute.
      if (attempts >= maxAttempts && sinceFirstClaim() >= giveUpMs) {
        let staticSource: string | null | undefined
        try {
          staticSource = await deps.store.staticSource(workspace)
        } catch {
          staticSource = undefined
        }
        if (staticSource === null) {
          return await finish('failed', 'promote', { reason: `gave up after ${attempts} failed run(s): ${message}`, blockers: [] })
        }
      }
      return await release(message, backoff(attempts), true)
    } finally {
      clearInterval(heartbeat)
      if (!settled) {
        // Reached only when a hand-back or a finish itself threw. The row
        // then returns by its lease if this fails too.
        await deps.store.release(claim, { reason: 'unit ended without handing the row back', retryAfterMs: retryMs, counted: false })
          .catch((error: unknown) => warn(`[summary-birth-queue] ${label(workspace)}: the hand-back failed (the lease returns the row): ${String(error)}`))
      }
    }
  }

  async function tickOnce(): Promise<SummaryBirthTick> {
    const candidates = await deps.store.candidates(windowCap)
    const units: SummaryBirthUnitResult[] = []
    // Only what this cell owns is CLAIMED: a non-owner that claimed and
    // handed back would hold the owner off for a tick.
    for (const workspace of candidates) {
      // Re-read before every claim: a stop that lands mid-window ends it.
      if (!deps.killSwitch()) break
      if (!deps.owns(workspace)) continue
      const claim = await deps.store.claim(workspace)
      if (!claim) continue
      // ONE AT A TIME: a promotion holds its workspace's lifecycle lock and
      // waits out a 15 s fence; nothing is gained running two.
      try {
        units.push(await runUnit(claim))
      } catch (error) {
        // A hand-back or a finish that THREW (the unit's `finally` has
        // already tried to hand the row back; its lease does otherwise).
        // The next unit still runs.
        const reason = `the unit's bookkeeping failed: ${error instanceof Error ? error.message : String(error)}`
        warn(`[summary-birth-queue] ${label(workspace)}: ${reason}`)
        units.push({ workspace, result: 'retry', reason, counted: false })
      }
    }
    return { ran: true, candidates: candidates.length, units }
  }

  return {
    async resume() {
      const released = await deps.store.releaseOwnClaims()
      if (released > 0) log(`[summary-birth-queue] resumed ${released} born-summary promotion(s) this cell (${deps.cellId}) held before it restarted`)
      return released
    },
    async tick() {
      if (inFlight) return { ran: false, refused: 'tick_in_flight', candidates: 0, units: [] }
      if (!deps.killSwitch()) return { ran: false, refused: 'kill_switch', candidates: 0, units: [] }
      const running = tickOnce()
      inFlight = running
      try {
        return await running
      } finally {
        inFlight = null
      }
    },
    async drain() {
      await inFlight?.catch(() => undefined)
    },
  }
}
