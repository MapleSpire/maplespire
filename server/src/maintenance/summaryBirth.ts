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
 * a workspace BORN summary — « espace entreprise » chosen by a human
 * at creation (`POST /api/landscapes` with `summary: true`).
 *
 * ── WHAT "BORN SUMMARY" IS, MECHANICALLY ──
 *
 * The ordinary creation (`createLandscape`) followed by the ONE promotion
 * primitive (`promoteSummaryWorkspace`) that every promoted workspace goes
 * through. There is deliberately no second way to mint a summary root: the
 * primitive's invariants (write head durable and claimed before the root names
 * it, allow-list committed before the flip, the fence wait, fsck/seals/
 * freshness/claims as preconditions) are the ones fsck and the static plane
 * were built against.
 *
 * the promotion no longer runs inside the request. The creation
 * writes a `summary_birth_requests` row in its own transaction and answers
 * 202; the cell that owns the workspace runs the promotion from that row
 * (`summaryBirthQueue.ts`, which says why: under sync cells the request's
 * process holds no lease on what it just created, and every in-request birth
 * answered 409). Until the row is finished the workspace is listed
 * « En préparation… » and its root is refused to every client, on every
 * process. That keeps clients from
 * OPENING it; it does not stop a client from binding a socket to it before its
 * root fetch is refused, which the census counts — the queue waits that out
 * (`summaryBirthQueue.ts`, `SUMMARY_BIRTH_WAITED`).
 *
 * ── WHO ──
 *
 * The operator only (a platform admin, identified, at EVERY auth stage — the
 * same rule as a promotion's apply in `summaryMigrationRoute.ts`), for a promotion and for a creation alike,
 * as confirmed by the product owner on 2026-12-01.
 *
 * ── WHAT A REFUSAL LEAVES ──
 *
 * The landscape exists and stays ORDINARY; it is not deleted (nothing proves
 * no one opened it since) and an operator can promote it later. The row says
 * `refused` (or `failed`) with the reason, the listing carries it to the
 * creator, and the audit line records it. A workspace with a static row is
 * never refused: it is finished, or finished by the repair door.
 */

import type { AuthStage } from '../auth/middleware.js'
import type { AuditEvent } from '../auth/audit.js'
import type { WorkspaceKey } from '../readModel/projector.js'
import type { PromotionBlockerCode } from './promoteSummaryWorkspace.js'
import { summaryMigrationAuditActor } from './summaryMigrationRoute.js'

/** Only `summary: true` asks for a born-summary workspace — never a truthy
 * near-miss (`'true'`, `1`): a boot contract is not chosen by accident. */
export function summaryBirthRequested(body: unknown): boolean {
  return ((body ?? {}) as { summary?: unknown }).summary === true
}

export interface SummaryBirthCaller {
  stage: AuthStage
  isPlatformAdmin: boolean
  authenticated: boolean
}

export type SummaryBirthAuthorization =
  | { allowed: true }
  | { allowed: false; status: 403; error: string }

/**
 * Operator only, at EVERY stage (no "open below stage on" half: a birth is an
 * apply, there is no report mode). Checked BEFORE anything is created.
 */
export function authorizeSummaryBirth(caller: SummaryBirthCaller): SummaryBirthAuthorization {
  if (caller.authenticated && caller.isPlatformAdmin) return { allowed: true }
  return {
    allowed: false,
    status: 403,
    error: caller.authenticated
      ? 'forbidden: creating an enterprise (summary) workspace is an operator decision and requires a platform admin'
      : 'forbidden: creating an enterprise (summary) workspace requires an identified platform admin, '
        + `and this request carries no session (AUTH stage '${caller.stage}')`,
  }
}

/**
 * The refusals a BRAND-NEW workspace answers only because its projector has
 * not caught up yet — the ones a birth waits out. Measured: the first two are
 * what a never-opened workspace answers before its projector is attached
 *. `projector-instance-mismatch` is a
 * projector restarted in the window; `promotion-in-flight` another door of the
 * same workspace. Since the born-summary promotion the queue waits out a few more (the quiesce
 * among them — waited for, never overridden): `SUMMARY_BIRTH_WAITED` in
 * `summaryBirthQueue.ts`, which says why.
 */
export const SUMMARY_BIRTH_TRANSIENT_BLOCKERS: ReadonlySet<PromotionBlockerCode> = new Set([
  'read-model-not-sealed',
  'read-model-not-caught-up',
  'projector-instance-mismatch',
  'promotion-in-flight',
])

/** The audit action every finished birth writes, applied, refused or failed. */
export const SUMMARY_BIRTH_AUDIT_ACTION = 'platform.create-summary-workspace'

/** How a birth ENDED, as its row and its audit line record it. */
export interface SummaryBirthFinal {
  state: 'applied' | 'refused' | 'failed'
  /** `promote` (the primitive applied), `repair` (a HYBRID workspace finished
   * by the flag-repair door), `already-complete` (a run applied and died
   * before recording it). */
  via: string
  /** Claims of the row, the finishing one included. */
  runs: number
  /** From the REQUEST to the finish. */
  elapsedMs: number
  /** The cell that finished it. */
  cellId: string
  writeHeadUrl?: string | null
  allowListSize?: number
  fenceWaitMs?: number
  staticSource?: string
  reason?: string
  blockers?: string[]
}

/**
 * The audit line of a birth, written ONCE, when its row is finished (in the
 * same transaction — `summaryBirthQueue.ts`): WHO asked (the platform admin,
 * never skipped for lack of one — `summaryMigrationAuditActor`), WHEN
 * (`audit_log.at`), WHICH workspace (`targetId`), and the outcome.
 */
export function summaryBirthAuditEvent(args: {
  actorUserId: string | null | undefined
  orgId: string | null
  workspace: WorkspaceKey
  name: string
  final: SummaryBirthFinal
}): AuditEvent {
  const { final } = args
  return {
    orgId: args.orgId,
    actorUserId: summaryMigrationAuditActor(args.actorUserId),
    action: SUMMARY_BIRTH_AUDIT_ACTION,
    targetKind: 'workspace',
    targetId: `${args.workspace.landscapeId}/${args.workspace.versionId}`,
    detail: {
      name: args.name,
      outcome: final.state,
      via: final.via,
      queued: true,
      runs: final.runs,
      elapsedMs: final.elapsedMs,
      cellId: final.cellId,
      ...(final.state === 'applied'
        ? {
          writeHeadUrl: final.writeHeadUrl ?? null,
          ...(final.allowListSize !== undefined ? { allowListSize: final.allowListSize } : {}),
          ...(final.fenceWaitMs !== undefined ? { fenceWaitMs: final.fenceWaitMs } : {}),
        }
        : { reason: final.reason ?? null, blockers: final.blockers ?? [] }),
    },
  }
}

/** A listed version, as `GET /api/landscapes` answers it. */
interface ListedVersion { id: string; status: string }

/**
 * The listing as a client must see it: a version whose birth is still owed is
 * `preparing` (not openable — `versionStatus.ts` on the client, the root
 * refusal on the server), and every born version carries `summaryBirth` so its
 * creator learns how it ended. Pure; the states come from
 * `summaryBirthStatuses`.
 */
export function withSummaryBirths<V extends ListedVersion, L extends { versions: V[] }>(
  landscapes: L[],
  births: ReadonlyMap<string, { state: string; reason: string | null }>,
): L[] {
  if (births.size === 0) return landscapes
  return landscapes.map((landscape) => ({
    ...landscape,
    versions: landscape.versions.map((version) => {
      const birth = births.get(version.id)
      if (!birth) return version
      const pending = birth.state === 'pending'
      return {
        ...version,
        status: pending && version.status === 'active' ? 'preparing' : version.status,
        // The root is not handed out while the promotion is owed (the root
        // route refuses it too): a session bound to it would break the quiesce.
        ...(pending && 'rootUrl' in version ? { rootUrl: '' } : {}),
        summaryBirth: { state: birth.state, ...(birth.reason ? { reason: birth.reason } : {}) },
      }
    }),
  }))
}
