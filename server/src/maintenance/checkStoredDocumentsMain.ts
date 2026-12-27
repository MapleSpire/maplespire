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
 *   node dist/maintenance/checkStoredDocumentsMain.js [--json]
 *
 * See `checkStoredDocuments.ts`. Exit code: 0 every document is whole; 1 some
 * are not; 2 the check could not read everything, which is not an all clear.
 */
import 'dotenv/config'
import { pool } from '../db.js'
import { durableHeadsDecoder } from '../readModel/durableHeadsDecoder.js'
import { checkExitCode, checkStoredDocuments, describeCheck } from './checkStoredDocuments.js'

async function main(): Promise<number> {
  const args = process.argv.slice(2)
  if (args.some((arg) => arg !== '--json')) { console.error('usage: checkStoredDocumentsMain.js [--json]'); return 2 }
  const result = await checkStoredDocuments(pool, (done, total) => {
    if (done % 1_000 === 0) console.error(`${done} / ${total}`)
  })
  console.log(args.length ? JSON.stringify(result, null, 2) : describeCheck(result).join('\n'))
  return checkExitCode(result)
}

main().then((code) => { process.exitCode = code }, (error: unknown) => {
  console.error('INCOMPLETE CHECK: this is not an all clear.', error)
  process.exitCode = 2
}).finally(async () => {
  await durableHeadsDecoder.close().catch(() => undefined)
  await pool.end().catch(() => undefined)
})
