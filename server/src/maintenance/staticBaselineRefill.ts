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

import type { StorageAdapterInterface } from '@automerge/automerge-repo'
import type { Pool } from 'pg'
import type { WorkspaceKey } from '../readModel/projector.js'
import { repairRowsFromStaticBaseline, type StaticBaselineRowsReport } from '../readModel/staticBaselineRows.js'
import {
  seedStaticBaseline,
  witnessStaticBaseline,
  type StaticBaselineCheckReport,
  type StaticBaselineSeedReport,
} from '../readModel/staticBaselineSeed.js'

/**
 * The OPERATOR's door to the static baseline (`npm run seed:static-baseline`,
 * owner decision of 2026-12-10): the queue that fills old workspaces is off by
 * default, and fsck's `static-baseline-complete` had no command to answer it.
 *
 * Witness only by default, like the other operator commands; `apply` fills an
 * unseeded workspace first; `reseed` (with `apply`) also rebuilds a table that
 * is sealed but `differs`. `apply` then brings the rows to that table:
 * the answer to a promotion that could not do it. `ok` is the witness's word
 * AFTER the run, never the seed's (a seed that says `seeded` is not the proof
 * that the table is right), and the rows must have been compared.
 */
export async function refillStaticBaseline(options: {
  db: Pool
  storage: StorageAdapterInterface
  workspace: WorkspaceKey
  apply?: boolean
  reseed?: boolean
  resolveTimeoutMs?: number
}): Promise<{ ok: boolean; seed: StaticBaselineSeedReport | null; rows: StaticBaselineRowsReport | null; check: StaticBaselineCheckReport }> {
  const { db, storage, workspace, resolveTimeoutMs } = options
  const seed = options.apply
    ? await seedStaticBaseline({ db, storage, workspace, resolveTimeoutMs, reseed: options.reseed })
    : null
  const rows = seed?.outcome === 'seeded' || seed?.outcome === 'already-seeded'
    ? await repairRowsFromStaticBaseline({ db, storage, workspace, resolveTimeoutMs })
    : null
  const check = await witnessStaticBaseline({ db, storage, workspace, resolveTimeoutMs })
  const rowsRight = !rows || ((rows.outcome === 'repaired' || rows.outcome === 'unchanged') && rows.left === 0)
  return { ok: check.outcome === 'complete' && rowsRight, seed, rows, check }
}
