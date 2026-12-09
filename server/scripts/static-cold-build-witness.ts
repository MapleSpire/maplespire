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
 * The static cold build (`runStaticColdBuild`, the static cold build) of ONE summary
 * workspace, as an independent witness for a harness: the `ro_*` rows rebuilt
 * from durable Automerge storage into a shadow and compared row for row with
 * the live ones. Used by `scripts/e2e-summary-visibility.mjs
 * --suite=rotated-promotion`: a late write the static plane
 * forwarded is in the current overlay head, so the rebuild serves it too.
 *
 * It waits (up to `WITNESS_SETTLE_MS`, default 120 s) for the static queue to
 * hold no unprojected revision, then runs up to three builds while one reads
 * `inconclusive` (a pass committed meanwhile). Prints one JSON line:
 * `{ outcome, reason, rowsOutOfStep, diffs, attempts, judged }`.
 *
 * `--tables=ro_objects,ro_connections` judges only those tables: exit 0 when
 * the build is conclusive and none of them differs (every diff is still
 * printed). Without it, exit 0 only on `equal`. Observed on the rotated-workspace promotion
 * runs: the workspace promoted LAST reads `differs` on `ro_diagrams` alone
 * (its three seeded diagrams) whenever its DiagramDoc catch-up has not run yet — the server log names only the other
 * workspace's catch-up as completed. That says
 * nothing about the entity rows this witness is asked about.
 *
 *   cd server && DATABASE_URL=postgres://… npx tsx scripts/static-cold-build-witness.ts <landscapeId> <versionId> [--tables=a,b]
 *
 * Writes outside the shadow only what every cold build writes: the seal when
 * the id sets agree, and a `read_model_static_cold_builds` row.
 */

import pg from 'pg'
import { PostgresStorageAdapter } from '../src/automergeStorage.js'
import { runStaticColdBuild } from '../src/readModel/staticColdBuild.js'
import { envNumber } from '../src/envNumber.js'
import { guardIdleClientErrors } from '../src/db/poolErrorGuard.js'

async function main(): Promise<number> {
  const args = process.argv.slice(2)
  const [landscapeId, versionId] = args.filter((arg) => !arg.startsWith('--'))
  const tablesArg = args.find((arg) => arg.startsWith('--tables='))
  const judged = tablesArg ? tablesArg.slice('--tables='.length).split(',').filter(Boolean) : null
  const connectionString = process.env.DATABASE_URL
  if (!landscapeId || !versionId || !connectionString) {
    console.error('usage: DATABASE_URL=… tsx scripts/static-cold-build-witness.ts <landscapeId> <versionId>')
    return 2
  }
  const settleMs = envNumber('WITNESS_SETTLE_MS', { minimum: 0, maximum: 600_000, integer: true, fallback: 120_000 })
  const db = guardIdleClientErrors(new pg.Pool({ connectionString, max: 4 }), 'static-cold-build-witness')
  try {
    const owed = async () => Number((await db.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM read_model_static_document_queue
        WHERE landscape_id = $1 AND version_id = $2 AND revision > projected_revision`,
      [landscapeId, versionId])).rows[0]!.n)
    const deadline = Date.now() + settleMs
    while ((await owed()) > 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 1_000))
    const workspace = { landscapeId, versionId }
    let build = await runStaticColdBuild({ db, storage: new PostgresStorageAdapter({ db }), workspace })
    const attempts = [{ outcome: build.outcome, reason: build.reason }]
    for (let attempt = 1; attempt < 3 && build.outcome === 'inconclusive'; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5_000))
      build = await runStaticColdBuild({ db, storage: new PostgresStorageAdapter({ db }), workspace })
      attempts.push({ outcome: build.outcome, reason: build.reason })
    }
    console.log(JSON.stringify({
      workspace,
      outcome: build.outcome,
      reason: build.reason,
      rowsOutOfStep: build.rowsOutOfStep,
      diffs: build.diffs.map((diff) => ({
        table: diff.table, liveOnly: diff.liveOnly, shadowOnly: diff.shadowOnly, liveSample: diff.liveSample,
      })),
      attempts,
      judged: judged ?? 'all',
    }))
    if (!judged) return build.outcome === 'equal' ? 0 : 1
    if (build.outcome !== 'equal' && build.outcome !== 'differs') return 1
    return build.diffs.some((diff) => judged.includes(diff.table) && (diff.liveOnly || diff.shadowOnly)) ? 1 : 0
  } finally {
    await db.end().catch(() => undefined)
  }
}

main().then((code) => process.exit(code), (error) => {
  console.error(error instanceof Error ? error.stack ?? error.message : String(error))
  process.exit(1)
})
