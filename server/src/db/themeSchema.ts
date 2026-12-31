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

import type { PoolClient } from 'pg'

/** Revision zero preserves pre-migration rows without vouching for their origin. */
export async function ensureThemeSchema(client: PoolClient): Promise<void> {
  // Community theme gallery. Stores untrusted theme source + the
  // base skin config; the code is only ever executed client-side in the worker
  // sandbox, never on the server.
  await client.query(`
    CREATE TABLE IF NOT EXISTS theme_plugins (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      author TEXT NOT NULL,
      version TEXT NOT NULL,
      sdk_version TEXT NOT NULL,
      code TEXT NOT NULL,
      base_config JSONB NOT NULL,
      price INTEGER NOT NULL DEFAULT 0,
      installs INTEGER NOT NULL DEFAULT 0,
      reports INTEGER NOT NULL DEFAULT 0,
      hidden BOOLEAN NOT NULL DEFAULT false,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `)
  // Migrate older installs that predate these columns.
  await client.query(`ALTER TABLE theme_plugins ADD COLUMN IF NOT EXISTS price INTEGER NOT NULL DEFAULT 0`)
  await client.query(`ALTER TABLE theme_plugins ADD COLUMN IF NOT EXISTS reports INTEGER NOT NULL DEFAULT 0`)
  await client.query(`ALTER TABLE theme_plugins ADD COLUMN IF NOT EXISTS hidden BOOLEAN NOT NULL DEFAULT false`)
  await client.query('ALTER TABLE theme_plugins ADD COLUMN IF NOT EXISTS revision INTEGER NOT NULL DEFAULT 0')
  await client.query(`
    CREATE TABLE IF NOT EXISTS theme_revisions (
      theme_id TEXT NOT NULL REFERENCES theme_plugins(id),
      revision INTEGER NOT NULL CHECK (revision > 0),
      publisher_user_id TEXT NOT NULL,
      published_at TIMESTAMPTZ NOT NULL,
      content_sha256 TEXT NOT NULL,
      payload JSONB NOT NULL,
      PRIMARY KEY (theme_id, revision)
    )
  `)
  await client.query(`
    CREATE OR REPLACE FUNCTION theme_revisions_immutable() RETURNS trigger AS $$
    BEGIN
      RAISE EXCEPTION 'theme_revisions is append-only: % is not permitted', TG_OP;
    END;
    $$ LANGUAGE plpgsql
  `)
  await client.query(`DROP TRIGGER IF EXISTS theme_revisions_no_update_delete ON theme_revisions`)
  await client.query(`
    CREATE TRIGGER theme_revisions_no_update_delete
    BEFORE UPDATE OR DELETE ON theme_revisions
    FOR EACH ROW EXECUTE FUNCTION theme_revisions_immutable()
  `)
  // A report covers exactly one publication. Installs count distinct users
  // across the lifetime of the theme and use the reserved revision zero.
  await client.query(`
    CREATE TABLE IF NOT EXISTS theme_activity (
      theme_id TEXT NOT NULL REFERENCES theme_plugins(id),
      user_id TEXT NOT NULL,
      revision INTEGER NOT NULL CHECK (revision >= 0),
      kind TEXT NOT NULL CHECK (
        (kind = 'install' AND revision = 0) OR (kind = 'report' AND revision > 0)
      ),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (theme_id, kind, revision, user_id)
    )
  `)
}
