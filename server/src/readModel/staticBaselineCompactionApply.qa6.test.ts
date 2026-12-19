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

/** QA lens, round 3 (QA6): killers for the r3 delta, on fake pools. */
import { describe, expect, it } from 'vitest'
import type { Pool } from 'pg'
import type { Repo } from '@automerge/automerge-repo'
import { applyStaticBaselineCompaction, summarizeStaticCompactionApply, type StaticCompactionApplyReport } from './staticBaselineCompactionApply.js'

/** Four keys granted; the first `folds` read owes a fold, the second does not
 * (so `recoverOnly` reaches the locks and returns `nothing-to-compact`). */
function pools(unlockAnswer: boolean) {
  let foldReads = 0
  const db = {
    query: async (sql: string) => {
      if (sql.includes('read_model_static_baseline_folds')) {
        foldReads += 1
        return { rows: foldReads === 1 ? [{ fold_id: 'f1' }] : [] }
      }
      return { rows: [] }
    },
    connect: async () => ({
      on: () => undefined,
      off: () => undefined,
      query: async (sql: string) => {
        if (sql.includes('pg_try_advisory_lock')) return { rows: [{ locked: true }] }
        if (sql.includes('pg_advisory_unlock')) return { rows: [{ unlocked: true }] }
        return { rows: [] }
      },
      release: () => undefined,
    }),
  } as unknown as Pool
  const lockDb = {
    connect: async () => ({
      query: async (sql: string) => (sql.includes('pg_try_advisory_lock')
        ? { rows: [{ locked: true, pid: 7 }] }
        : { rows: [{ unlocked: unlockAnswer, pid: 7 }] }),
      release: () => undefined,
    }),
  } as unknown as Pool
  return { db, lockDb }
}

const run = ({ db, lockDb }: { db: Pool; lockDb: Pool }) => applyStaticBaselineCompaction({
  db, lockDb, storage: {} as never, repo: {} as Repo, workspace: { landscapeId: 'l', versionId: 'v' },
  staticFence: () => (() => (async () => undefined) as never) as never, recoverOnly: true, release: async () => false,
})

describe('QA6: the r3 delta of the static baseline compaction pass', () => {
  it('QA6-U1 the lifecycle exit witness reaches the report: false when the unlock could not prove it, true otherwise', async () => {
    const unproven = await run(pools(false))
    expect(unproven.outcome).toBe('nothing-to-compact')
    expect(unproven.exclusionProven).toBe(false)
    const proven = await run(pools(true))
    expect(proven.exclusionProven).toBe(true)
  })

  it('QA6-U2 the summary line says EXCLUSION NOT PROVEN only when it was not', () => {
    const base = {
      workspace: { landscapeId: 'l', versionId: 'v' }, outcome: 'applied', reason: null, recovered: false, plan: null,
      foldId: null, folded: { object: [], connection: [] }, rewritten: [], added: [], seedId: null, durationMs: 1,
    } as unknown as StaticCompactionApplyReport
    expect(summarizeStaticCompactionApply({ ...base, exclusionProven: false })).toMatch(/EXCLUSION NOT PROVEN/)
    expect(summarizeStaticCompactionApply({ ...base, exclusionProven: true })).not.toMatch(/EXCLUSION NOT PROVEN/)
    expect(summarizeStaticCompactionApply({ ...base, exclusionProven: null })).not.toMatch(/EXCLUSION NOT PROVEN/)
  })
})
