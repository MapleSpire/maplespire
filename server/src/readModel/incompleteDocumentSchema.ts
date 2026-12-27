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
 * The stored documents found incomplete, one row per incident, and
 * what an administrator accepted about each. A resolved row stays: it is the
 * history of what happened.
 *
 * `missing` are the hashes of changes others depend on and storage does not
 * have; `orphans`, the stored changes that cannot apply without them;
 * `unreadable`, the sha256 of damaged bytes. These and `heads` only grow while
 * the incident is open: it ends when ALL of it is held again
 * (`incompleteDocumentVerdict.ts`). No document content is kept here.
 *
 * `state`: `blocking`, the workspace is refused; `accepted`, served on an
 * administrator's word; `observed`, known, and nothing is refused for it.
 *
 * No foreign key: a version's deletion must not wait on an incident, and the
 * catalogue is not in the same database as this table once cells have their
 * own (`db/tableHomes.json`). Readers join `versions` themselves.
 */

import type { Queryable } from './types.js'

export async function ensureIncompleteDocumentSchema(db: Queryable): Promise<void> {
  await db.query(`
    CREATE TABLE IF NOT EXISTS read_model_incomplete_documents (
      id                   BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      landscape_id         TEXT NOT NULL,
      version_id           TEXT NOT NULL,
      document_id          TEXT NOT NULL,
      role                 TEXT NOT NULL
                             CHECK (role IN ('root', 'model-meta', 'registry', 'shard', 'diagram', 'unknown')),
      state                TEXT NOT NULL CHECK (state IN ('blocking', 'accepted', 'observed')),
      missing              TEXT[] NOT NULL DEFAULT '{}',
      orphans              TEXT[] NOT NULL DEFAULT '{}',
      unreadable           TEXT[] NOT NULL DEFAULT '{}',
      heads                TEXT[] NOT NULL DEFAULT '{}',
      observed_watermark   BIGINT NOT NULL DEFAULT 0,
      first_seen_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
      last_seen_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
      resolved_at          TIMESTAMPTZ,
      accepted_at          TIMESTAMPTZ,
      accepted_by          TEXT,
      accepted_digest      TEXT,
      accepted_missing     TEXT[] NOT NULL DEFAULT '{}',
      accepted_orphans     TEXT[] NOT NULL DEFAULT '{}',
      accepted_unreadable  TEXT[] NOT NULL DEFAULT '{}',
      accepted_heads       TEXT[] NOT NULL DEFAULT '{}',
      CONSTRAINT read_model_incomplete_documents_acceptance
        CHECK ((accepted_at IS NULL) = (accepted_by IS NULL)
           AND (accepted_at IS NULL) = (accepted_digest IS NULL))
    )
  `)
  await db.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_read_model_incomplete_documents_open
    ON read_model_incomplete_documents (document_id) WHERE resolved_at IS NULL`)
  await db.query(`CREATE INDEX IF NOT EXISTS idx_read_model_incomplete_documents_document
    ON read_model_incomplete_documents (document_id, observed_watermark)`)
  await db.query(`CREATE INDEX IF NOT EXISTS idx_read_model_incomplete_documents_workspace
    ON read_model_incomplete_documents (landscape_id, version_id) WHERE resolved_at IS NULL`)
}
