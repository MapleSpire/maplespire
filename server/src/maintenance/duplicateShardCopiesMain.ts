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
 *   node dist/maintenance/duplicateShardCopiesMain.js [--json]
 *
 * See `duplicateShardCopies.ts`. Exit code: 0 no element reads otherwise after
 * the upgrade; 1 some do; 2 the census could not read everything, which is not
 * an all clear. It prints ids and field names, never a value.
 */
import 'dotenv/config'
import { pool } from '../db.js'
import { censusDuplicateShardCopies, censusExitCode, describeCensus } from './duplicateShardCopies.js'

async function main(): Promise<number> {
  const args = process.argv.slice(2)
  if (args.some((arg) => arg !== '--json')) { console.error('usage: duplicateShardCopiesMain.js [--json]'); return 2 }
  const result = await censusDuplicateShardCopies(pool)
  console.log(args.length ? JSON.stringify(result, null, 2) : describeCensus(result).join('\n'))
  return censusExitCode(result)
}

main().then((code) => { process.exitCode = code }, (error: unknown) => {
  console.error('INCOMPLETE CENSUS: this is not an all clear.', error)
  process.exitCode = 2
}).finally(() => pool.end().catch(() => undefined))
