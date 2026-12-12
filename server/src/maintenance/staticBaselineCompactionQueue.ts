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

import { claimDueWork, completeDueWork, enqueueDueWork, pruneCompletedDueWork, releaseDueWork } from './dueWork.js'
import { enumerateMaintainableWorkspaces } from './maintainableWorkspaces.js'
import {
  createStaticPlaneReaperQueue,
  DEFAULT_CLAIM_LEASE_MS,
  type StaticPlaneReaperQueueDeps,
  type StaticPlaneReaperQueueSeam,
} from './staticPlaneReaperQueue.js'

/**
 * the static-plane ageing work — the queue of the static baseline compaction: once a day per
 * summary workspace, one unit per window, under the due-work row and the
 * coordinator's lock, never on a takeover or recovery path.
 * The loop IS the reaper queue's (`createStaticPlaneReaperQueue`): the same
 * claim, hand-back and retry rules, under this job's name.
 *
 * `STATIC_BASELINE_COMPACTION` = `report` (default) | `apply` | `off`. Any
 * other value reads as `report`. `apply` runs the pass that folds
 * (`readModel/staticBaselineCompactionApply.ts`); making it the default is a
 * decision of its own (design §4 quater).
 */
export const STATIC_BASELINE_COMPACTION_JOB = 'static_baseline_compaction' as const

export function staticBaselineCompactionMode(env: NodeJS.ProcessEnv = process.env): 'off' | 'report' | 'apply' {
  const value = (env.STATIC_BASELINE_COMPACTION ?? '').trim().toLowerCase()
  return value === 'off' || value === 'apply' ? value : 'report'
}

export function createStaticBaselineCompactionQueue(deps: Omit<StaticPlaneReaperQueueDeps, 'name'>) {
  return createStaticPlaneReaperQueue({ ...deps, name: 'static-baseline-compaction-queue' })
}

export function staticBaselineCompactionDueWorkSeam(
  db: Parameters<typeof enumerateMaintainableWorkspaces>[0] & Parameters<typeof claimDueWork>[0],
  cellId: string,
  leaseMs = DEFAULT_CLAIM_LEASE_MS,
): StaticPlaneReaperQueueSeam {
  const job = STATIC_BASELINE_COMPACTION_JOB
  return {
    maintainable: () => enumerateMaintainableWorkspaces(db),
    summaryWorkspaces: async () => (await db.query<{ landscape_id: string; version_id: string }>(
      // A sparse draft has no baseline of its own to compact.
      `SELECT landscape_id, version_id FROM read_model_static_workspaces WHERE base_version_id IS NULL`,
    )).rows.map((row) => ({ landscapeId: row.landscape_id, versionId: row.version_id })),
    prune: (beforeSlot) => pruneCompletedDueWork(db, job, beforeSlot),
    enqueue: ({ landscapeId, versionId }, slot) => enqueueDueWork(db, { job, landscapeId, versionId }, slot),
    claim: (limit) => claimDueWork(db, job, cellId, leaseMs, limit),
    complete: (claim) => completeDueWork(db, claim),
    release: (claim, error, retryAfterMs) => releaseDueWork(db, claim, error, retryAfterMs),
  }
}
