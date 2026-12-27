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

import type { Pool } from 'pg'
import { addVersionsPlacementGroup } from '../db/versionsPlacementGroup.js'

/** Migration 0011 on a hand-made `versions` table: above one partition a cell
 * reads its column. The real function, so a fixture cannot drift from it. */
export async function installPlacementGroupSchema(pool: Pool): Promise<void> {
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    // Columns every real installation has (`db.ts`), which a fixture may omit.
    await client.query(`ALTER TABLE versions
      ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'version',
      ADD COLUMN IF NOT EXISTS parent_version_id TEXT`)
    await addVersionsPlacementGroup(client, { partitionCount: 2, log: () => {} })
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined)
    throw error
  } finally {
    client.release()
  }
}
