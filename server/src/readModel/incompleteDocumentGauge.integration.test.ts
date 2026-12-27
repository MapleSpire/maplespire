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

import { execFile } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createIsolatedSchemaDb, type IsolatedSchemaDb } from '../testing/isolatedSchema.js'
import { IncompleteDocumentSampler } from './incompleteDocumentGauge.js'
import { ensureReadModelSchema } from './schema.js'

describe.skipIf(!process.env.TEST_DATABASE_URL)('the incomplete-document gauge on PostgreSQL', () => {
  let db: IsolatedSchemaDb
  beforeAll(async () => {
    db = await createIsolatedSchemaDb(process.env.TEST_DATABASE_URL!, 'incomplete_gauge')
    await ensureReadModelSchema(db.pool)
    await db.pool.query('CREATE TABLE versions (id TEXT PRIMARY KEY, landscape_id TEXT NOT NULL)')
    await db.pool.query(`INSERT INTO versions VALUES ('v', 'l')`)
    const incident = (id: string, version: string, state: string, resolved = false) => db.pool.query(
      `INSERT INTO read_model_incomplete_documents (document_id, landscape_id, version_id, role, state, resolved_at)
       VALUES ($1, 'l', $2, 'shard', $3, CASE WHEN $4 THEN now() END)`, [id, version, state, resolved])
    await incident('a', 'v', 'blocking')
    await incident('b', 'v', 'blocking')
    await incident('c', 'v', 'observed')
    await incident('d', 'v', 'blocking', true)
    await incident('e', 'deleted-version', 'blocking')
  })
  afterAll(async () => { await db?.teardown() })

  const read = (sampler: IncompleteDocumentSampler) =>
    Object.fromEntries(sampler.samples()[0]!.values.map(({ labels, value }) => [labels!.state, value]))

  it('the command both alerts carry names the workspace and the document of each incident they count', async () => {
    const text = readFileSync(new URL('../../../infra/monitoring/alerts.yml', import.meta.url), 'utf8')
    const commands = [...text.matchAll(/^ *node dist\/(maintenance\/unblockIncompleteDocumentMain)\.js (--list)$/gm)]
    expect(commands).toHaveLength(2)
    const [, entry, flag] = commands[0]!
    const url = new URL(process.env.TEST_DATABASE_URL!)
    url.searchParams.set('options', `-csearch_path=${db.schema}`)
    const { stdout } = await promisify(execFile)(process.execPath, ['--import', 'tsx', `src/${entry}.ts`, flag!], {
      cwd: fileURLToPath(new URL('../..', import.meta.url)), env: { ...process.env, DATABASE_URL: url.toString() },
    })
    expect(stdout.trim().split('\n').filter((line) => line.includes('--landscape'))).toEqual([
      'blocking  --landscape l --version v  document a (shard)',
      'blocking  --landscape l --version v  document b (shard)',
      'observed  --landscape l --version v  document c (shard)',
    ])
  }, 60_000)

  it('counts the open incidents of versions that exist, by state; unknown is NaN, never zero', async () => {
    const sampler = new IncompleteDocumentSampler(db.pool as never)
    expect(read(sampler)).toEqual({ blocking: NaN, accepted: NaN, observed: NaN })
    await sampler.sample()
    expect(read(sampler)).toEqual({ blocking: 2, accepted: 0, observed: 1 })
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    await db.pool.query('ALTER TABLE read_model_incomplete_documents RENAME TO gone')
    await sampler.sample()
    await db.pool.query('ALTER TABLE gone RENAME TO read_model_incomplete_documents')
    expect(read(sampler)).toEqual({ blocking: NaN, accepted: NaN, observed: NaN })
    expect(sampler.samples()[1]!.values).toEqual([{ value: 1 }])
    await sampler.sample()
    expect(read(sampler).blocking).toBe(2)
    vi.restoreAllMocks()
  })
})
