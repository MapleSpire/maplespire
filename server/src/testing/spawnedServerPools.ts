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
 * The pools of a real server started by a test: production's sizes, and idle
 * connections given back after 2 s instead of 30.
 *
 * The suites that start several servers share one PostgreSQL with every other
 * file, and almost all the connections they hold are idle. The sizes stay
 * production's on purpose: a smaller pool is another server. At
 * `DB_READ_MODEL_POOL_MAX=1` one overlay rotation waits for a second client
 * while it holds the only one, at 2 two of them can, and below 3
 * `SYNC_CELL_DB_POOL_MAX` turns a listener off when partitions are placed
 *
 * Spread it over `process.env`.
 */
export const SPAWNED_SERVER_POOLS = { DB_IDLE_TIMEOUT_MS: '2000' } as const
