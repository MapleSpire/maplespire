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
 * the static-plane ageing work — fill (or check) the complete static baseline of ONE summary
 * workspace, by hand.
 *
 *   npm run seed:static-baseline -- --landscape X --version Y
 *   npm run seed:static-baseline -- --landscape X --version Y --apply
 *   npm run seed:static-baseline -- --landscape X --version Y --apply --reseed
 *
 * CHECK-ONLY by default: the table is compared with the base documents and
 * the verdict recorded for fsck. `--apply` fills an unseeded workspace;
 * `--reseed` (with `--apply`) also rebuilds one whose check reads `differs`.
 * Automerge documents are only read. Safe with the servers up: one seed per
 * workspace at a time (`busy` otherwise), and while a table is being rebuilt
 * the projector keeps rows rather than delete them.
 *
 * Exit code: 0 when the table is complete, 1 when it is not (the reason is
 * printed), 2 on a call it cannot honour or an unexpected failure.
 */
import 'dotenv/config'
import { PostgresStorageAdapter } from '../src/automergeStorage.js'
import { pool } from '../src/db.js'
import { refillStaticBaseline } from '../src/maintenance/staticBaselineRefill.js'

function flag(args: string[], name: string): string | undefined {
  const index = args.indexOf(name)
  const value = index >= 0 ? args[index + 1] : undefined
  return value && !value.startsWith('--') ? value : undefined
}

async function main(): Promise<number> {
  try {
    const args = process.argv.slice(2)
    const landscapeId = flag(args, '--landscape')
    const versionId = flag(args, '--version')
    const apply = args.includes('--apply')
    const reseed = args.includes('--reseed')
    // A mistyped argument must not pass for a check that was asked for.
    const unknown = args.some((arg, index) => !['--landscape', '--version', '--apply', '--reseed', '--json'].includes(arg)
      && !['--landscape', '--version'].includes(args[index - 1] ?? ''))
    if (!landscapeId || !versionId || (reseed && !apply) || unknown) {
      console.error('usage: seed:static-baseline -- --landscape X --version Y [--apply [--reseed]] [--json]')
      return 2
    }
    const result = await refillStaticBaseline({
      db: pool, storage: new PostgresStorageAdapter({ db: pool }), workspace: { landscapeId, versionId }, apply, reseed,
    })
    if (args.includes('--json')) console.log(JSON.stringify(result, null, 2))
    else {
      const { seed, rows, check } = result
      if (seed) {
        console.log(`seed: ${seed.outcome}${seed.reason ? ` (${seed.reason})` : ''}; `
          + `${seed.outcome === 'seeded' ? `${seed.entities.object} objects, ${seed.entities.connection} connections` : 'nothing written'}; `
          + `${Math.round(seed.durationMs)} ms`)
      }
      if (rows) {
        console.log(`rows: ${rows.outcome}${rows.reason ? ` (${rows.reason})` : ''}; `
          + `objects ${rows.objects.written} written, ${rows.objects.removed} removed; `
          + `connections ${rows.connections.written} written, ${rows.connections.removed} removed; ${rows.left} left`)
      }
      console.log(`check: ${check.outcome ?? 'not applicable'}${check.reason ? ` (${check.reason})` : ''}; `
        + `missing ${check.missing}, extra ${check.extra}, differing ${check.differing}; ${Math.round(check.durationMs)} ms`)
    }
    return result.ok ? 0 : 1
  } finally {
    await pool.end()
  }
}

main().then((code) => { process.exitCode = code }, (error: unknown) => {
  console.error('[seed:static-baseline] failed:', error)
  process.exitCode = 2
})
