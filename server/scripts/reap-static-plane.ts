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
 * the static-plane reaper — the static plane reaper, by hand, for one summary workspace.
 *
 *   npm run reap:static-plane -- --landscape X --version Y
 *   npm run reap:static-plane -- --landscape X --version Y --apply --expect-digest <sha256>
 *   npm run reap:static-plane -- --landscape X --version Y --json
 *
 * REPORT-ONLY by default, like `npm run fsck` and `npm run promote-summary`:
 * the plan, what it would remove and its exact digest. `--apply` REQUIRES
 * `--expect-digest`, the digest a report printed: the apply recomputes the
 * plan and refuses when it moved. The run takes the coordinator's FENCED lock
 * (`static_plane_reaper`), so it does not overlap the queued job — PROVIDED
 * this process and the servers agree on `MAINTENANCE_WORKSPACE_KEYED`: the
 * keyed and the job-name lock are separate key spaces (`coordinator.ts`). It
 * runs the
 * the static cold build cold build before and after as its witness. GC frees the shards on
 * its own next pass (`npm run audit:global-gc`, or the daily worker).
 *
 * Exit code: 0 reported / applied / nothing to reap, 1 refused or
 * inconclusive or witness-failed, 2 on an unexpected failure.
 */
import 'dotenv/config'
import { PostgresStorageAdapter } from '../src/automergeStorage.js'
import { pool } from '../src/db.js'
import { MaintenanceCoordinator } from '../src/maintenance/coordinator.js'
import { STATIC_PLANE_REAPER_JOB } from '../src/maintenance/staticPlaneReaperQueue.js'
import { runStaticColdBuild } from '../src/readModel/staticColdBuild.js'
import { runStaticPlaneReaper, summarizeStaticPlaneReaper } from '../src/readModel/staticPlaneReaper.js'

function flag(args: string[], name: string): string | undefined {
  const index = args.indexOf(name)
  const value = index >= 0 ? args[index + 1] : undefined
  return value && !value.startsWith('--') ? value : undefined
}

async function main(): Promise<number> {
  const args = process.argv.slice(2)
  const landscapeId = flag(args, '--landscape')
  const versionId = flag(args, '--version')
  const apply = args.includes('--apply')
  const expectedDigest = flag(args, '--expect-digest')
  if (!landscapeId || !versionId) {
    console.error('usage: reap:static-plane -- --landscape X --version Y [--apply --expect-digest D] [--json]')
    return 2
  }
  if (apply && !expectedDigest) {
    console.error('--apply needs --expect-digest: run without --apply first and pass the digest it printed')
    return 2
  }
  const workspace = { landscapeId, versionId }
  const coordinator = new MaintenanceCoordinator(pool, `reap-static-plane-${process.pid}`)
  try {
    const outcome = await coordinator.runFenced(STATIC_PLANE_REAPER_JOB, (fence) => runStaticPlaneReaper({
      db: pool,
      storage: new PostgresStorageAdapter({ db: pool }),
      workspace,
      apply,
      expectedDigest,
      fence,
      coldBuild: () => runStaticColdBuild({ db: pool, storage: new PostgresStorageAdapter({ db: pool }), workspace }),
    }), { workspace })
    if (outcome.status !== 'completed') {
      console.error(`not run: ${outcome.status} (another run holds the reaper lock, or the process is stopping)`)
      return 1
    }
    const report = outcome.value
    if (args.includes('--json')) console.log(JSON.stringify(report, null, 2))
    else {
      console.log(summarizeStaticPlaneReaper(report))
      for (const candidate of report.candidates.slice(0, 50)) {
        console.log(`  ${candidate.collection} ${candidate.documentId} retain_until=${candidate.retainUntil}`)
      }
      if (report.candidates.length > 50) console.log(`  … ${report.candidates.length - 50} more (--json for all)`)
      if (report.lateWrites.length) console.log(`  LATE WRITES to reaped documents: ${report.lateWrites.join(', ')}`)
    }
    return ['reported', 'applied', 'nothing-to-reap'].includes(report.outcome) ? 0 : 1
  } finally {
    coordinator.stopAccepting()
    await coordinator.drain()
    await pool.end()
  }
}

main().then((code) => { process.exitCode = code }, (error: unknown) => {
  console.error('[reap:static-plane] failed:', error)
  process.exitCode = 2
})
