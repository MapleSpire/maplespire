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
 * the audit line of an OPERATOR SCRIPT apply (`promote-summary`,
 * `demote-summary`, `repair-summary-flag`), the same line the HTTP routes
 * write (`summaryMigrationAuditEvent`), with `via: 'operator-script'` and the
 * OS account that ran the script as its actor.
 *
 * Called AFTER the primitive reported `applied` — the workspace has already
 * changed by then, so a failed audit insert cannot undo it. The caller turns
 * that failure into a non-zero exit that SAYS the change was applied and the
 * line is missing, rather than a silent success.
 */

import { userInfo } from 'node:os'
import type { Pool } from 'pg'
import { appendAudit } from '../auth/audit.js'
import {
  operatorScriptAuditActor,
  summaryMigrationAuditEvent,
  type SummaryMigrationAppliedFacts,
  type SummaryMigrationTarget,
} from './summaryMigrationRoute.js'

/** The OS account running this process; `USER` when `userInfo()` throws (a
 * uid with no passwd entry, e.g. some containers). */
export function scriptOsUser(env: NodeJS.ProcessEnv = process.env): string | null {
  try {
    return userInfo().username
  } catch {
    return env.USER ?? env.USERNAME ?? null
  }
}

/** Exit code of a script whose apply HAPPENED but whose audit line is missing:
 * distinct from 1 (refused) and 2 (failed), so a caller can tell them apart. */
export const EXIT_APPLIED_UNAUDITED = 3

/**
 * The one tail every operator script runs after its primitive: when the report
 * says APPLIED, write the audit line; if that fails, say the change WAS applied
 * and set {@link EXIT_APPLIED_UNAUDITED}. Returns whether a line was written.
 */
export async function auditScriptOutcome(args: {
  db: Pool
  tag: string
  workspace: SummaryMigrationTarget
  /** `null` when the report applied nothing (nothing to audit). */
  facts: SummaryMigrationAppliedFacts | null
  osUser?: string | null
  log?: (message: string, error: unknown) => void
  setExitCode?: (code: number) => void
}): Promise<boolean> {
  if (!args.facts) return false
  try {
    await auditOperatorScriptApply(args.db, args.workspace, args.facts, args.osUser === undefined ? scriptOsUser() : args.osUser)
    return true
  } catch (error) {
    ;(args.log ?? ((message, cause) => console.error(message, cause)))(
      `[${args.tag}] the change WAS APPLIED, but its audit line could not be written:`, error,
    )
    ;(args.setExitCode ?? ((code) => { process.exitCode = code }))(EXIT_APPLIED_UNAUDITED)
    return false
  }
}

export async function auditOperatorScriptApply(
  db: Pool,
  workspace: SummaryMigrationTarget,
  facts: SummaryMigrationAppliedFacts,
  osUser: string | null = scriptOsUser(),
): Promise<void> {
  await appendAudit(db, summaryMigrationAuditEvent({
    actorUserId: operatorScriptAuditActor(osUser),
    workspace,
    via: 'operator-script',
    facts,
  }))
}
