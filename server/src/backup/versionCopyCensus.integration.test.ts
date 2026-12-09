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
 * the summary version copy (review, durability lens B1): the backup's document census counts a
 * mapped document with no content chunk as a violation — and a summary copy's
 * DiagramDoc not opened yet has none BY DESIGN. It is exempt exactly when
 * every one of its pins still resolves (fsck's `document-present` rule); a
 * lazy document with a lost pin, and an ordinary empty one, stay violations.
 *
 * The census reads `public.*` (`relationExists`), so this runs in a database
 * of its own, created and dropped here. Skips without TEST_DATABASE_URL.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import pg from 'pg'
import { randomBytes } from 'node:crypto'
import { collectDocumentCensus } from './backupRestore.js'
import { guardIdleClientErrors } from '../db/poolErrorGuard.js'
import { ensureVersionCopySchema } from '../readModel/versionCopySchema.js'

const CONNECTION = process.env.TEST_DATABASE_URL

describe.skipIf(!CONNECTION)('T-SUM-9 — the document census and a copy\'s lazy DiagramDocs', () => {
  const name = `tsum9_census_${randomBytes(4).toString('hex')}`
  let admin: pg.Client
  let db: pg.Pool

  beforeAll(async () => {
    admin = new pg.Client({ connectionString: CONNECTION })
    await admin.connect()
    await admin.query(`CREATE DATABASE ${name}`)
    const url = new URL(CONNECTION!)
    url.pathname = `/${name}`
    db = guardIdleClientErrors(new pg.Pool({ connectionString: url.toString(), max: 2 }), 'versionCopyCensus')
    await db.query(`CREATE TABLE automerge_storage (key TEXT PRIMARY KEY, data BYTEA NOT NULL)`)
    await db.query(`CREATE TABLE automerge_document_workspace (document_id TEXT PRIMARY KEY, landscape_id TEXT, version_id TEXT)`)
    await ensureVersionCopySchema(db)
    await db.query(`INSERT INTO read_model_version_copies (landscape_id, version_id, source_version_id, mode, root_document_id)
                    VALUES ('ls', 'copy', 'source', 'version', 'root')`)
    // lazyA: pinned, its pin resolves. lazyZ: no pin (its source never stored
    // it). plainB: an ordinary empty mapping. storedC: has content.
    await db.query(`INSERT INTO automerge_document_workspace VALUES ('lazyA', 'ls', 'copy'), ('lazyZ', 'ls', 'copy'),
                    ('plainB', 'ls', 'copy'), ('storedC', 'ls', 'copy')`)
    await db.query(`INSERT INTO read_model_version_copy_documents (landscape_id, version_id, source_document_id, kind, copy_document_id, state)
                    VALUES ('ls', 'copy', 'srcA', 'diagram', 'lazyA', 'lazy'), ('ls', 'copy', 'srcZ', 'diagram', 'lazyZ', 'lazy')`)
    await db.query(`INSERT INTO read_model_version_copy_pins VALUES ('ls', 'copy', 'srcA', 'srcA/snapshot/1')`)
    await db.query(`INSERT INTO automerge_storage VALUES ('srcA/snapshot/1', '\\x01'), ('storedC/snapshot/1', '\\x02')`)
  })

  afterAll(async () => {
    await db?.end().catch(() => undefined)
    await admin?.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`).catch(() => undefined)
    await admin?.end().catch(() => undefined)
  })

  it('exempts lazy documents whose pins resolve (and pin-less ones); counts the ordinary empty one', async () => {
    const census = await collectDocumentCensus(db)
    expect(census.status).toBe('complete')
    expect(census.mapped).toBe(4)
    expect(census.unretiredViolations).toBe(1)
    expect(census.violationSample).toEqual(['plainB'])
  })

  it('the pin moved to the kept chunks by the trigger still resolves', async () => {
    await db.query(`DELETE FROM automerge_storage WHERE key = 'srcA/snapshot/1'`)
    expect((await db.query(`SELECT key FROM read_model_version_copy_chunks`)).rows).toEqual([{ key: 'srcA/snapshot/1' }])
    expect((await collectDocumentCensus(db)).unretiredViolations).toBe(1)
  })

  it('a lazy document with a LOST pin is a violation again', async () => {
    await db.query(`DELETE FROM read_model_version_copy_chunks`)
    const census = await collectDocumentCensus(db)
    expect(census.unretiredViolations).toBe(2)
    expect([...census.violationSample].sort()).toEqual(['lazyA', 'plainB'])
  })
})
